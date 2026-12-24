#!/usr/bin/env bun
/**
 * Client startup report (#1656). Compiles an empty baseline program and
 * both client startup builds, then times cold and warm launches of the
 * `sandbox run` disabled path:
 *
 * - cold: the first execution of a fresh copy of the binary, which is what
 *   a newly installed or updated client sees;
 * - warm: a relaunch of a binary that has already run once.
 *
 * The empty baseline separates the Bun runtime and the one-time cost of
 * executing a new file from the time spent loading llamactl's module graph.
 * Not imported by bin.ts, so it is never part of a compiled client.
 *
 *   bun packages/cli/src/startup-report.ts --out=<dir> [--samples=<n>]
 */
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  AGENT_COMPILE_FLAGS,
  STARTUP_BUILDS,
  type StartupBuild,
  startupCompileFlags,
} from "./commands/artifacts.js";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "./safe-fs.js";

export type StartupVariant = "baseline" | StartupBuild;
const VARIANTS: readonly StartupVariant[] = ["baseline", ...STARTUP_BUILDS];

export interface SampleSummary {
  count: number;
  min: number;
  median: number;
  p90: number;
  max: number;
}

export interface LaunchResult {
  elapsedMs: number;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface StartupReportDeps {
  compile: (variant: StartupVariant, outfile: string) => void;
  copy: (from: string, to: string) => void;
  remove: (path: string) => void;
  size: (path: string) => number;
  launch: (path: string) => LaunchResult;
}

export interface StartupEnvironment {
  platform: string;
  release: string;
  arch: string;
  cpu: string;
  bun: string;
}

export interface VariantReport {
  sizeBytes: number;
  cold: number[];
  warm: number[];
  coldSummary: SampleSummary;
  warmSummary: SampleSummary;
}

/** Medians, in milliseconds. firstLaunchMs = runtimeMs + moduleLoadMs + firstExecutionMs. */
export interface StartupBreakdown {
  build: StartupBuild;
  firstLaunchMs: number;
  warmLaunchMs: number;
  runtimeMs: number;
  moduleLoadMs: number;
  firstExecutionMs: number;
  warmSpeedupVsStandard: number;
}

export interface StartupReport {
  schema: "llamactl.startup-report/v1";
  environment: StartupEnvironment;
  samplesPerKind: number;
  variants: Record<StartupVariant, VariantReport>;
  /** Cold minus warm median of the empty baseline: the cost with no llamactl code. */
  baselineFirstExecutionMs: number;
  breakdown: StartupBreakdown[];
}

export function summarizeSamples(samples: readonly number[]): SampleSummary {
  if (samples.length === 0) throw new Error("summarizeSamples: no samples");
  const sorted = samples.toSorted((a, b) => a - b);
  const n = sorted.length;
  const at = (index: number): number => sorted[index] ?? Number.NaN;
  const mid = Math.floor(n / 2);
  return {
    count: n,
    min: at(0),
    median: n % 2 === 1 ? at(mid) : (at(mid - 1) + at(mid)) / 2,
    p90: at(Math.ceil(0.9 * n) - 1),
    max: at(n - 1),
  };
}

const DEFER_STDERR = "llamactl sandbox: DEFER disabled\n";

function checkLaunch(variant: StartupVariant, result: LaunchResult): number {
  const expected =
    variant === "baseline" ? { exitCode: 0, stderr: "" } : { exitCode: 75, stderr: DEFER_STDERR };
  if (
    result.exitCode !== expected.exitCode ||
    result.stdout !== "" ||
    result.stderr !== expected.stderr
  ) {
    throw new Error(
      `${variant} launch exited ${String(result.exitCode)} (expected ${String(expected.exitCode)}); stderr: ${JSON.stringify(result.stderr)}`,
    );
  }
  return result.elapsedMs;
}

function measureVariant(
  variant: StartupVariant,
  samples: number,
  workDir: string,
  deps: StartupReportDeps,
): VariantReport {
  const binary = join(workDir, variant);
  deps.compile(variant, binary);
  try {
    const sizeBytes = deps.size(binary);
    const cold = Array.from({ length: samples }, (_, i) => {
      const copy = join(workDir, `${variant}-cold-${String(i)}`);
      deps.copy(binary, copy);
      try {
        return checkLaunch(variant, deps.launch(copy));
      } finally {
        deps.remove(copy);
      }
    });
    // The priming launch is the binary's own first execution; it is a cold
    // sample in all but name, so it is discarded rather than counted as warm.
    checkLaunch(variant, deps.launch(binary));
    const warm = Array.from({ length: samples }, () => checkLaunch(variant, deps.launch(binary)));
    return {
      sizeBytes,
      cold,
      warm,
      coldSummary: summarizeSamples(cold),
      warmSummary: summarizeSamples(warm),
    };
  } finally {
    deps.remove(binary);
  }
}

export function collectStartupReport(opts: {
  samples: number;
  workDir: string;
  environment: StartupEnvironment;
  deps: StartupReportDeps;
}): StartupReport {
  const measured = {} as Record<StartupVariant, VariantReport>;
  for (const variant of VARIANTS) {
    measured[variant] = measureVariant(variant, opts.samples, opts.workDir, opts.deps);
  }
  const runtimeMs = measured.baseline.warmSummary.median;
  const standardWarm = measured.standard.warmSummary.median;
  const breakdown = STARTUP_BUILDS.map((build): StartupBreakdown => {
    const { coldSummary, warmSummary } = measured[build];
    return {
      build,
      firstLaunchMs: coldSummary.median,
      warmLaunchMs: warmSummary.median,
      runtimeMs,
      moduleLoadMs: warmSummary.median - runtimeMs,
      firstExecutionMs: coldSummary.median - warmSummary.median,
      warmSpeedupVsStandard: standardWarm / warmSummary.median,
    };
  });
  return {
    schema: "llamactl.startup-report/v1",
    environment: opts.environment,
    samplesPerKind: opts.samples,
    variants: measured,
    baselineFirstExecutionMs:
      measured.baseline.coldSummary.median - measured.baseline.warmSummary.median,
    breakdown,
  };
}

const ms = (value: number): string => value.toFixed(2);

export function renderStartupReport(report: StartupReport): string {
  const env = report.environment;
  const n = String(report.samplesPerKind);
  const lines = [
    "# Client startup report",
    "",
    `Bun ${env.bun} on ${env.platform} ${env.release} ${env.arch} (${env.cpu}). ${n} cold and ${n} warm samples per build, timed from spawn to exit of \`llamactl sandbox run\` with remote checks disabled.`,
    "",
    "A cold sample is the first execution of a fresh copy of the binary. A warm sample relaunches a binary that has already run once. Times are in milliseconds.",
    "",
    "| Build | Size (MiB) | Cold median | Cold max | Warm median | Warm p90 | Warm max |",
    "| ----- | ---------- | ----------- | -------- | ----------- | -------- | -------- |",
    ...VARIANTS.map((variant) => {
      const v = report.variants[variant];
      return `| ${variant} | ${(v.sizeBytes / (1024 * 1024)).toFixed(1)} | ${ms(v.coldSummary.median)} | ${ms(v.coldSummary.max)} | ${ms(v.warmSummary.median)} | ${ms(v.warmSummary.p90)} | ${ms(v.warmSummary.max)} |`;
    }),
    "",
    "## First launch breakdown",
    "",
    "Medians. Runtime is the warm launch of the empty baseline. Module load is the warm launch minus the runtime. First execution is the cold launch minus the warm launch.",
    "",
    "| Build | First launch | Runtime | Module load | First execution | Warm speedup vs standard |",
    "| ----- | ------------ | ------- | ----------- | --------------- | ------------------------ |",
    ...report.breakdown.map(
      (b) =>
        `| ${b.build} | ${ms(b.firstLaunchMs)} | ${ms(b.runtimeMs)} | ${ms(b.moduleLoadMs)} | ${ms(b.firstExecutionMs)} | ${b.warmSpeedupVsStandard.toFixed(2)}x |`,
    ),
    "",
    `The first execution of the empty compiled program takes ${ms(report.baselineFirstExecutionMs)} ms longer than its warm launch, with no llamactl code loaded.`,
    "",
    "## Samples",
    "",
    "In execution order.",
  ];
  for (const variant of VARIANTS) {
    for (const kind of ["cold", "warm"] as const) {
      lines.push(
        "",
        `### ${variant} ${kind}`,
        "",
        "```text",
        report.variants[variant][kind].map(ms).join(", "),
        "```",
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function parseStartupReportArgs(
  argv: readonly string[],
): { out: string; samples: number } | { error: string } {
  let out: string | undefined;
  let samples = 30;
  for (const arg of argv) {
    if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else if (arg.startsWith("--samples=")) {
      const value = arg.slice("--samples=".length);
      if (!/^[1-9]\d*$/.test(value)) {
        return { error: `startup-report: --samples must be a positive whole number (${value})` };
      }
      samples = Number(value);
    } else {
      return { error: `startup-report: unknown argument ${arg}` };
    }
  }
  if (out === undefined || out === "") return { error: "startup-report: --out=<dir> is required" };
  return { out, samples };
}

function realDeps(workDir: string): StartupReportDeps {
  const home = join(workDir, "home");
  mkdirSync(home, { mode: 0o700 });
  const baselineSrc = join(workDir, "baseline.ts");
  writeFileSync(baselineSrc, "process.exit(0);\n");
  const entry = join(import.meta.dir, "bin.ts");
  const env = { HOME: home, TMPDIR: workDir, PENUMBRA_REMOTE_HEAVY: "0" };
  return {
    compile: (variant, outfile): void => {
      const flags = variant === "baseline" ? [] : startupCompileFlags(variant);
      const built = Bun.spawnSync(
        [
          process.execPath,
          "build",
          "--compile",
          ...AGENT_COMPILE_FLAGS,
          ...flags,
          variant === "baseline" ? baselineSrc : entry,
          "--outfile",
          outfile,
        ],
        { cwd: workDir, env: { ...env, PATH: process.env["PATH"] ?? "/usr/bin:/bin" } },
      );
      if (built.exitCode !== 0) {
        throw new Error(`compile ${variant} failed: ${built.stderr.toString()}`);
      }
    },
    copy: (from, to): void => {
      copyFileSync(from, to);
    },
    remove: (path): void => {
      rmSync(path, { force: true });
    },
    size: (path): number => statSync(path).size,
    launch: (path): LaunchResult => {
      const argv = [
        path,
        "sandbox",
        "run",
        "--worktree",
        join(workDir, "repo"),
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
      const start = performance.now();
      const result = Bun.spawnSync(argv, { cwd: workDir, env });
      const elapsedMs = performance.now() - start;
      return {
        elapsedMs,
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    },
  };
}

function main(argv: readonly string[]): number {
  const parsed = parseStartupReportArgs(argv);
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    return 64;
  }
  const out = resolve(parsed.out);
  const workDir = mkdtempSync(join(realpathSync(tmpdir()), "llamactl-startup-report-"));
  try {
    const report = collectStartupReport({
      samples: parsed.samples,
      workDir,
      environment: {
        platform: platform(),
        release: release(),
        arch: arch(),
        cpu: cpus()[0]?.model ?? "CPU unavailable",
        bun: Bun.version,
      },
      deps: realDeps(workDir),
    });
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "startup-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    const markdown = renderStartupReport(report);
    writeFileSync(join(out, "startup-report.md"), markdown);
    process.stdout.write(markdown);
    return 0;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
