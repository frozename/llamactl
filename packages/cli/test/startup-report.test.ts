import { describe, expect, test } from "bun:test";
import { basename } from "node:path";

import * as report from "../src/startup-report.js";

/**
 * #1656 — the client startup report: cold and warm launch samples for an
 * empty compiled baseline and both startup builds, summarized and broken
 * down into runtime, module load and first-execution time. Compile, copy,
 * launch and remove are injected; nothing is built or spawned here.
 */

const ENVIRONMENT = {
  platform: "darwin",
  release: "27.2.0",
  arch: "arm64",
  cpu: "Test CPU",
  bun: "1.4.3",
};

const WARM_MS: Record<string, number> = { baseline: 10, standard: 200, bytecode: 70 };
const FIRST_EXEC_MS = 900;
const DEFER = "llamactl sandbox: DEFER disabled\n";

interface Recorder {
  compiled: { variant: string; outfile: string }[];
  copies: { from: string; to: string }[];
  launches: string[];
  removed: string[];
}

function fakeDeps(opts?: { badExit?: string }): { deps: report.StartupReportDeps; rec: Recorder } {
  const rec: Recorder = { compiled: [], copies: [], launches: [], removed: [] };
  const variantOf = (path: string): string => basename(path).split("-")[0] ?? "";
  const deps: report.StartupReportDeps = {
    compile: (variant, outfile) => {
      rec.compiled.push({ variant, outfile });
    },
    copy: (from, to) => {
      rec.copies.push({ from, to });
    },
    remove: (path) => {
      rec.removed.push(path);
    },
    size: (path) => (variantOf(path) === "bytecode" ? 99 : 80) * 1024 * 1024,
    launch: (path) => {
      rec.launches.push(path);
      const variant = variantOf(path);
      const cold = basename(path).includes("-cold-");
      const elapsedMs = (WARM_MS[variant] ?? 0) + (cold ? FIRST_EXEC_MS : 0);
      if (variant === "baseline") return { elapsedMs, exitCode: 0, stdout: "", stderr: "" };
      return {
        elapsedMs,
        exitCode: opts?.badExit === variant ? 1 : 75,
        stdout: "",
        stderr: opts?.badExit === variant ? "boom\n" : DEFER,
      };
    },
  };
  return { deps, rec };
}

describe("summarizeSamples", () => {
  test("reports count, min, median, p90 and max", () => {
    expect(report.summarizeSamples([5, 1, 3, 2, 4])).toEqual({
      count: 5,
      min: 1,
      median: 3,
      p90: 5,
      max: 5,
    });
  });

  test("an even count takes the mean of the middle pair", () => {
    const samples = Array.from({ length: 30 }, (_, i) => i + 1);
    expect(report.summarizeSamples(samples)).toEqual({
      count: 30,
      min: 1,
      median: 15.5,
      p90: 27,
      max: 30,
    });
  });

  test("refuses an empty sample set", () => {
    expect(() => report.summarizeSamples([])).toThrow("no samples");
  });
});

describe("collectStartupReport", () => {
  test("collects cold and warm samples for the baseline and both builds", () => {
    const { deps, rec } = fakeDeps();
    const result = report.collectStartupReport({
      samples: 3,
      workDir: "/scratch",
      environment: ENVIRONMENT,
      deps,
    });
    expect(rec.compiled.map((c) => c.variant)).toEqual(["baseline", "standard", "bytecode"]);
    expect(rec.compiled.map((c) => c.outfile)).toEqual([
      "/scratch/baseline",
      "/scratch/standard",
      "/scratch/bytecode",
    ]);
    // Each cold sample runs a fresh copy once and removes it.
    expect(rec.copies).toHaveLength(9);
    expect(rec.copies[0]).toEqual({ from: "/scratch/baseline", to: "/scratch/baseline-cold-0" });
    expect(new Set(rec.copies.map((c) => c.to)).size).toBe(9);
    // 3 cold + 1 discarded priming launch + 3 warm per variant.
    expect(rec.launches).toHaveLength(21);
    expect(rec.launches.slice(0, 7)).toEqual([
      "/scratch/baseline-cold-0",
      "/scratch/baseline-cold-1",
      "/scratch/baseline-cold-2",
      "/scratch/baseline",
      "/scratch/baseline",
      "/scratch/baseline",
      "/scratch/baseline",
    ]);
    expect(rec.removed).toContain("/scratch/baseline-cold-2");
    expect(rec.removed).toContain("/scratch/bytecode");

    expect(result.schema).toBe("llamactl.startup-report/v1");
    expect(result.samplesPerKind).toBe(3);
    expect(result.environment).toEqual(ENVIRONMENT);
    expect(result.variants.standard.cold).toEqual([1100, 1100, 1100]);
    expect(result.variants.standard.warm).toEqual([200, 200, 200]);
    expect(result.variants.bytecode.warmSummary.median).toBe(70);
    expect(result.variants.bytecode.sizeBytes).toBe(99 * 1024 * 1024);
    expect(result.baselineFirstExecutionMs).toBe(900);
  });

  test("breaks the first launch into runtime, module load and first execution", () => {
    const { deps } = fakeDeps();
    const result = report.collectStartupReport({
      samples: 3,
      workDir: "/scratch",
      environment: ENVIRONMENT,
      deps,
    });
    expect(result.breakdown).toEqual([
      {
        build: "standard",
        firstLaunchMs: 1100,
        warmLaunchMs: 200,
        runtimeMs: 10,
        moduleLoadMs: 190,
        firstExecutionMs: 900,
        warmSpeedupVsStandard: 1,
      },
      {
        build: "bytecode",
        firstLaunchMs: 970,
        warmLaunchMs: 70,
        runtimeMs: 10,
        moduleLoadMs: 60,
        firstExecutionMs: 900,
        warmSpeedupVsStandard: 200 / 70,
      },
    ]);
  });

  test("refuses a build whose launch does not defer as expected", () => {
    const { deps } = fakeDeps({ badExit: "bytecode" });
    expect(() =>
      report.collectStartupReport({
        samples: 2,
        workDir: "/scratch",
        environment: ENVIRONMENT,
        deps,
      }),
    ).toThrow("bytecode launch exited 1");
  });
});

describe("renderStartupReport", () => {
  test("renders the environment, summary, breakdown and every sample", () => {
    const { deps } = fakeDeps();
    const result = report.collectStartupReport({
      samples: 3,
      workDir: "/scratch",
      environment: ENVIRONMENT,
      deps,
    });
    const md = report.renderStartupReport(result);
    expect(md).toStartWith("# Client startup report\n");
    expect(md).toContain("Bun 1.4.3 on darwin 27.2.0 arm64 (Test CPU). 3 cold and 3 warm samples");
    expect(md).toContain("| standard | 80.0 | 1100.00 | 1100.00 | 200.00 | 200.00 | 200.00 |");
    expect(md).toContain("| bytecode | 99.0 | 970.00 | 970.00 | 70.00 | 70.00 | 70.00 |");
    expect(md).toContain("| bytecode | 970.00 | 10.00 | 60.00 | 900.00 | 2.86x |");
    expect(md).toContain("empty compiled program takes 900.00 ms");
    expect(md).toContain("### bytecode warm\n\n```text\n70.00, 70.00, 70.00\n```");
  });
});

describe("parseStartupReportArgs", () => {
  test("defaults to 30 samples and needs --out", () => {
    expect(report.parseStartupReportArgs(["--out=/r"])).toEqual({ out: "/r", samples: 30 });
    expect(report.parseStartupReportArgs([])).toEqual({
      error: "startup-report: --out=<dir> is required",
    });
  });

  test("accepts a positive whole --samples and refuses others", () => {
    expect(report.parseStartupReportArgs(["--out=/r", "--samples=5"])).toEqual({
      out: "/r",
      samples: 5,
    });
    expect(report.parseStartupReportArgs(["--out=/r", "--samples=0"])).toEqual({
      error: "startup-report: --samples must be a positive whole number (0)",
    });
    expect(report.parseStartupReportArgs(["--out=/r", "--bogus"])).toEqual({
      error: "startup-report: unknown argument --bogus",
    });
  });
});
