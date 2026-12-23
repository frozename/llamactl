import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";

import { insertPerfRun } from "../../src/matrix/store.js";
import { diffPerfRuns, PERF_METRIC_HIGHER_IS_BETTER, perfDiffMain } from "../../src/perf/diff.js";
import { okMetric, unavailableMetric } from "../../src/perf/normalise.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";

const PROTOTYPE_METRIC_NAMES = [
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "__proto__",
] as const;

let tmp: string;
let dbPath: string;

interface PerfDiffJson {
  diffs: {
    delta: number | null;
    reason: string | null;
    verdict: string;
  }[];
}

function provenance(): EvalProvenance {
  return {
    engine: "llamacpp",
    engine_version: "1.0.0",
    engine_commit: "c".repeat(40),
    binary_sha256: "b".repeat(64),
    gguf_sha256: "g".repeat(64),
    hf_revision: "h".repeat(40),
    quant: "Q4_K_M",
    ctx: 32768,
    flags: ["--ctx-size", "32768"],
    host: "h",
  };
}

function metricRow(runId: string, metricName: string, metric: MetricValue): PerfRunRow {
  return {
    run_id: runId,
    model_name: "m",
    suite_name: "perf",
    metric_name: metricName,
    metric,
    provenance: provenance(),
    started_at: "2026-11-01T00:00:00Z",
    host_machine: "h",
  };
}

function diffRows(
  metricName: string,
  baseline: MetricValue,
  candidate: MetricValue,
  opts: { tolerance?: number } = {},
): ReturnType<typeof diffPerfRuns> {
  return diffPerfRuns(
    [metricRow("base", metricName, baseline)],
    [metricRow("cand", metricName, candidate)],
    opts,
  );
}

function diffTenToFive(
  metricName: string,
  opts: { tolerance?: number } = {},
): ReturnType<typeof diffPerfRuns> {
  return diffRows(metricName, okMetric(10), okMetric(5), opts);
}

function seedConstructorRows(path: string): void {
  const db = new Database(path);
  try {
    insertPerfRun(db, metricRow("base", "constructor", okMetric(10)));
    insertPerfRun(db, metricRow("cand", "constructor", okMetric(5)));
  } finally {
    db.close();
  }
}

function captureStdout(fn: () => number): { exitCode: number; stdout: string } {
  let stdout = "";
  const stdoutSp = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  try {
    return { exitCode: fn(), stdout };
  } finally {
    (stdoutSp as { mockRestore: () => void }).mockRestore();
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-perf-diff-own-"));
  dbPath = join(tmp, "perf.sqlite");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("perf/diff own metric direction", () => {
  for (const metricName of PROTOTYPE_METRIC_NAMES) {
    test(`R1 ${metricName} is unavailable rather than using a prototype member`, () => {
      const diffs = diffTenToFive(metricName);

      expect(diffs).toHaveLength(1);
      expect(diffs[0]?.suite_name).toBe("perf");
      expect(diffs[0]?.metric_name).toBe(metricName);
      expect(diffs[0]?.verdict).toBe("unavailable");
      expect(diffs[0]?.delta).toBeNull();
      expect(diffs[0]?.reason).toBe(`no direction for metric ${metricName}`);
    });
  }

  test("R2 constructor stays unavailable inside the tolerance band", () => {
    const diffs = diffTenToFive("constructor", { tolerance: 0.5 });

    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.verdict).toBe("unavailable");
    expect(diffs[0]?.delta).toBeNull();
    expect(diffs[0]?.reason).toBe("no direction for metric constructor");
  });

  test("R3 in-process CLI reports constructor as unavailable and exits 0", () => {
    seedConstructorRows(dbPath);
    const result = captureStdout(() =>
      perfDiffMain(
        ["--db", dbPath, "--base", "base", "--candidate", "cand", "--format", "json"],
        {},
      ),
    );
    const doc = JSON.parse(result.stdout) as PerfDiffJson;

    expect(result.exitCode).toBe(0);
    expect(doc.diffs).toHaveLength(1);
    expect(doc.diffs[0]?.verdict).toBe("unavailable");
    expect(doc.diffs[0]?.delta).toBeNull();
    expect(doc.diffs[0]?.reason).toBe("no direction for metric constructor");
  });

  test("G1 every configured metric keeps its direction", () => {
    for (const [metricName, higherIsBetter] of Object.entries(PERF_METRIC_HIGHER_IS_BETTER)) {
      const diffs = diffTenToFive(metricName);

      expect(diffs).toHaveLength(1);
      expect(diffs[0]?.verdict).toBe(higherIsBetter ? "regressed" : "improved");
      expect(diffs[0]?.delta).toBe(-5);
      expect(diffs[0]?.reason).toBeNull();
    }
  });

  test("G2 decode_tps 10 to 5 is regressed", () => {
    expect(diffTenToFive("decode_tps")[0]?.verdict).toBe("regressed");
  });

  test("G3 load_cold_ms 10 to 5 is improved", () => {
    expect(diffTenToFive("load_cold_ms")[0]?.verdict).toBe("improved");
  });

  test("G4 mystery_ms has no direction even when a side is unavailable", () => {
    const diffs = diffRows("mystery_ms", okMetric(10), unavailableMetric("candidate missing"));

    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.verdict).toBe("unavailable");
    expect(diffs[0]?.delta).toBeNull();
    expect(diffs[0]?.reason).toBe("no direction for metric mystery_ms");
  });
});
