import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as artifacts from "../src/commands/artifacts.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

/**
 * #1656 — `artifacts build-agent --startup=<standard|bytecode>` chooses the
 * client startup build. `standard` stays the default and compiles exactly as
 * before; `bytecode` adds `--bytecode --format=esm`. Git, the compiling Bun
 * and the compile itself are injected, so nothing is built here.
 */

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

type Deps = {
  exec: (file: string, args: string[]) => string;
  spawn: (cmd: string[]) => Promise<number>;
  now: () => Date;
  buildBun: () => { path: string; version: string | null };
};

const api = artifacts as unknown as {
  STARTUP_BUILDS?: readonly string[];
  startupCompileFlags?: (build: string) => readonly string[];
  parseBuildFlags: (argv: string[]) => { error?: string; startupBuild?: string };
  buildAgentBinary: (opts: {
    target: artifacts.Platform;
    src: string | null;
    dir: string;
    startupBuild?: string;
    deps?: Deps;
  }) => Promise<{ ok: boolean; reason?: string }>;
  runBuildAgent: (argv: string[], deps?: Partial<Deps>) => Promise<number>;
  runArtifacts: (argv: string[]) => Promise<number>;
};

function fakeDeps(): { deps: Deps; spawnCalls: string[][] } {
  const spawnCalls: string[][] = [];
  const deps: Deps = {
    exec: (_file, args) => {
      if (args.includes("rev-parse")) return `${COMMIT}\n`;
      if (args.includes("--version")) return "1.4.3\n";
      return "";
    },
    spawn: (cmd) => {
      spawnCalls.push(cmd);
      const outfile = cmd[cmd.indexOf("--outfile") + 1];
      if (typeof outfile === "string") {
        mkdirSync(dirname(outfile), { recursive: true });
        writeFileSync(outfile, "compiled-bytes");
      }
      return Promise.resolve(0);
    },
    now: () => new Date("2026-12-23T10:00:00.000Z"),
    buildBun: () => ({ path: "/opt/fake/bun", version: "1.4.3" }),
  };
  return { deps, spawnCalls };
}

describe("artifacts build-agent startup build (#1656)", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "llamactl-startup-build-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });
  const src = (): string => join(tmp, "fake/packages/cli/src/bin.ts");

  test("lists the two startup builds with standard first", () => {
    expect(api.STARTUP_BUILDS).toEqual(["standard", "bytecode"]);
  });

  test("standard adds no compile flags and bytecode adds the bytecode ESM pair", () => {
    expect(api.startupCompileFlags?.("standard")).toEqual([]);
    expect(api.startupCompileFlags?.("bytecode")).toEqual(["--bytecode", "--format=esm"]);
  });

  test("parseBuildFlags defaults to standard", () => {
    expect(api.parseBuildFlags([]).startupBuild).toBe("standard");
  });

  test("parseBuildFlags accepts --startup=bytecode and --startup=standard", () => {
    expect(api.parseBuildFlags(["--startup=bytecode"]).startupBuild).toBe("bytecode");
    expect(api.parseBuildFlags(["--startup=standard"]).startupBuild).toBe("standard");
  });

  test("parseBuildFlags refuses an unknown startup build and names the allowed ones", () => {
    const parsed = api.parseBuildFlags(["--startup=fast"]);
    expect(parsed.error).toBe(
      "artifacts build-agent: unsupported --startup fast (allowed: standard, bytecode)",
    );
  });

  test("the default compile is unchanged: no bytecode or format flags", async () => {
    const fake = fakeDeps();
    const result = await api.buildAgentBinary({
      target: "linux-x64",
      src: src(),
      dir: tmp,
      deps: fake.deps,
    });
    expect(result.ok).toBe(true);
    const cmd = fake.spawnCalls[0] ?? [];
    expect(cmd).not.toContain("--bytecode");
    expect(cmd.some((arg) => arg.startsWith("--format"))).toBe(false);
  });

  test("startupBuild bytecode compiles with --bytecode --format=esm before the entry", async () => {
    const fake = fakeDeps();
    const result = await api.buildAgentBinary({
      target: "linux-x64",
      src: src(),
      dir: tmp,
      startupBuild: "bytecode",
      deps: fake.deps,
    });
    expect(result.ok).toBe(true);
    const cmd = fake.spawnCalls[0] ?? [];
    const entry = cmd.indexOf(src());
    expect(cmd.indexOf("--bytecode")).toBeGreaterThan(cmd.indexOf("--compile"));
    expect(cmd.indexOf("--bytecode")).toBeLessThan(entry);
    expect(cmd.indexOf("--format=esm")).toBeLessThan(entry);
    expect(cmd).toContain("--no-compile-autoload-dotenv");
    expect(cmd).toContain("--no-compile-autoload-bunfig");
  });

  test("runBuildAgent threads --startup=bytecode into the compile and announces it", async () => {
    const fake = fakeDeps();
    const { result, stderr } = await captureProcessStreams(() =>
      api.runBuildAgent(
        ["--startup=bytecode", `--src=${src()}`, `--dir=${tmp}`, "--target=linux-x64"],
        fake.deps,
      ),
    );
    expect(result).toBe(0);
    expect(fake.spawnCalls[0]).toContain("--bytecode");
    expect(stderr).toContain(
      "artifacts build-agent: bun build --compile --bytecode --format=esm --target=bun-linux-x64\n",
    );
    expect(stderr).toContain("  startup: bytecode\n");
  });

  test("runBuildAgent announces the standard build by default", async () => {
    const fake = fakeDeps();
    const { result, stderr } = await captureProcessStreams(() =>
      api.runBuildAgent([`--src=${src()}`, `--dir=${tmp}`, "--target=linux-x64"], fake.deps),
    );
    expect(result).toBe(0);
    expect(stderr).toContain("artifacts build-agent: bun build --compile --target=bun-linux-x64\n");
    expect(stderr).toContain("  startup: standard\n");
  });

  test("the usage documents --startup", async () => {
    const { stdout } = await captureProcessStreams(() =>
      api.runArtifacts(["build-agent", "--help"]),
    );
    expect(stdout).toContain("--startup=<build>");
    expect(stdout).toContain("standard | bytecode");
  });
});
