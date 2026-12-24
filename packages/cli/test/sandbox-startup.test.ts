import { expect, test } from "bun:test";
import { arch, cpus, release, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as artifacts from "../src/commands/artifacts.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "../src/safe-fs.js";

// #1656: both client startup builds must compile and behave identically.
// Reached through a namespace cast so the suite typechecks before the
// startup build choice lands.
const startupCompileFlags = (
  artifacts as unknown as { startupCompileFlags?: (build: string) => readonly string[] }
).startupCompileFlags;

test.each(["standard", "bytecode"])(
  "measures compiled sandbox disabled startup across 30 fresh processes (%s build)",
  (build) => {
    expect(typeof startupCompileFlags).toBe("function");
    const root = mkdtempSync(join(realpathSync(tmpdir()), "d34-startup-"));
    const executable = join(root, "llamactl");
    const home = join(root, "home");
    mkdirSync(home, { mode: 0o700 });
    try {
      const builder = Bun.spawnSync(
        [
          process.execPath,
          "build",
          "--compile",
          ...artifacts.AGENT_COMPILE_FLAGS,
          ...(startupCompileFlags?.(build) ?? []),
          join(import.meta.dir, "../src/bin.ts"),
          "--outfile",
          executable,
        ],
        {
          cwd: root,
          env: { HOME: home, TMPDIR: root, PATH: dirname(process.execPath) + ":/usr/bin:/bin" },
        },
      );
      expect(builder.exitCode, builder.stderr.toString()).toBe(0);
      const argv = [
        executable,
        "sandbox",
        "run",
        "--worktree",
        join(root, "repo"),
        "--cwd",
        ".",
        "--class",
        "test",
        "--local",
        "defer",
        "--shadow",
        "never",
        "--tag",
        "",
        "--",
        "bun",
        "test",
      ];
      const samples = Array.from({ length: 30 }, () => {
        const start = performance.now();
        const result = Bun.spawnSync(argv, {
          cwd: root,
          env: { HOME: home, TMPDIR: root, PENUMBRA_REMOTE_HEAVY: "0" },
        });
        const elapsed = performance.now() - start;
        expect(result.exitCode, result.stderr.toString()).toBe(75);
        expect(result.stdout.toString()).toBe("");
        expect(result.stderr.toString()).toBe("llamactl sandbox: DEFER disabled\n");
        return elapsed;
      });
      expect(samples).toHaveLength(30);
      expect(samples.every((value) => Number.isFinite(value) && value > 0)).toBe(true);
      const sorted = samples.toSorted((a, b) => a - b);
      const median = (sorted[14]! + sorted[15]!) / 2;
      const max = sorted[29]!;
      const targetMs = 150;
      const misses = samples.filter((value) => value >= targetMs).length;
      const status =
        misses === 0
          ? "TARGET MET"
          : "WARNING: TARGET MISSED. Performance follow-up required before D48.";
      process.stdout.write(
        `D34 startup (${build} build) ${process.platform} ${release()} ${arch()} ${cpus()[0]?.model ?? "CPU unavailable"} Bun ${Bun.version}\n` +
          `samples (ms): ${samples.map((value) => value.toFixed(2)).join(", ")}\n` +
          `median: ${median.toFixed(2)} ms, max: ${max.toFixed(2)} ms, target: ${String(targetMs)} ms\n` +
          `D34 startup performance: ${String(misses)} of ${String(samples.length)} launches at or above ${String(targetMs)} ms. ${status}\n`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120_000,
);
