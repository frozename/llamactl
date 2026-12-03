import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";

import { insertPerfRun } from "../../src/matrix/store.js";
import {
  diffPerfRuns,
  type PerfDiffMeta,
  renderPerfDiffJson,
  renderPerfDiffMd,
} from "../../src/perf/diff.js";
import { okMetric, unavailableMetric } from "../../src/perf/normalise.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";

const DIFF_SCRIPT = join(import.meta.dir, "../../src/perf/diff.ts");
const SPAWN_TIMEOUT_MS = 20_000;

const meta: PerfDiffMeta = {
  base: "base",
  cand: "cand",
  baseModel: "m",
  baseEngine: "llamacpp",
  candModel: "m",
  candEngine: "gufo",
  provenance: [],
};

let tmp: string;
let dbPath: string;

interface RunResult {
  exitCode: number;
  stderr: string;
  stdout: string;
}

interface JsonDiffEntry {
  baseline: unknown;
  candidate: unknown;
  delta: number | null;
  metric_name: string;
  reason: string | null;
  suite_name: string;
  verdict: string;
}

interface PerfDiffJsonDoc {
  baseline: string;
  candidate: string;
  diffs: JsonDiffEntry[];
  provenance: unknown[];
}

function provenance(engine: EvalProvenance["engine"]): EvalProvenance {
  return {
    engine,
    engine_version: "b1",
    engine_commit: "abc1234",
    binary_sha256: "a".repeat(64),
    gguf_sha256: "b".repeat(64),
    hf_revision: "c".repeat(40),
    quant: "Q4_K_M",
    ctx: 4096,
    flags: [],
    host: "h1",
    unavailable: {},
  };
}

function metricRows(
  runId: string,
  model: string,
  engine: EvalProvenance["engine"],
  metrics: Record<string, MetricValue>,
): PerfRunRow[] {
  return Object.entries(metrics).map(([metric_name, metric]) => ({
    run_id: runId,
    model_name: model,
    suite_name: "perf",
    metric_name,
    metric,
    provenance: provenance(engine),
    started_at: "2026-11-01T00:00:00Z",
    host_machine: "h1",
  }));
}

function diffFor(
  baseMetrics: Record<string, MetricValue>,
  candMetrics: Record<string, MetricValue>,
): ReturnType<typeof diffPerfRuns> {
  return diffPerfRuns(
    metricRows("base", "m", "llamacpp", baseMetrics),
    metricRows("cand", "m", "gufo", candMetrics),
  );
}

function run(args: string[]): RunResult {
  const proc = Bun.spawnSync([process.execPath, DIFF_SCRIPT, ...args], {
    env: { ...process.env, DEV_STORAGE: tmp },
    stderr: "pipe",
    stdout: "pipe",
  });
  const decode = new TextDecoder();
  return {
    exitCode: proc.exitCode,
    stderr: decode.decode(proc.stderr),
    stdout: decode.decode(proc.stdout),
  };
}

function seed(path: string, rows: PerfRunRow[]): void {
  const db = new Database(path);
  try {
    for (const row of rows) {
      insertPerfRun(db, row);
    }
  } finally {
    db.close();
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "perf-diff-reasons-"));
  dbPath = join(tmp, "perf.sqlite");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("perf/diff markdown unavailable reasons", () => {
  test("R1 lists an unavailable candidate metric after the metric rows", () => {
    const diffs = diffFor(
      { prefill_64k_tps: okMetric(100) },
      { prefill_64k_tps: unavailableMetric("prompt over ctx") },
    );
    const md = renderPerfDiffMd(diffs, meta);
    const lines = md.split("\n");

    expect(lines).toContain("Unavailable metrics:");
    expect(lines).toContain("- perf/prefill_64k_tps: candidate: prompt over ctx");
    expect(lines).toContain(
      "| perf | prefill_64k_tps | 100.00 | unavailable | n/a | unavailable |",
    );
    // The blank line is load-bearing: without it GFM folds the heading into the table.
    expect(md).toContain(
      "| perf | prefill_64k_tps | 100.00 | unavailable | n/a | unavailable |\n" +
        "\n" +
        "Unavailable metrics:\n" +
        "- perf/prefill_64k_tps: candidate: prompt over ctx\n",
    );
  });

  test("R2 lists the side missing a one-sided metric", () => {
    const missingCandidate = renderPerfDiffMd(diffFor({ c4_tps: okMetric(30) }, {}), meta).split(
      "\n",
    );
    expect(missingCandidate).toContain("- perf/c4_tps: candidate: missing in candidate");

    const missingBaseline = renderPerfDiffMd(diffFor({}, { c4_tps: okMetric(30) }), meta).split(
      "\n",
    );
    expect(missingBaseline).toContain("- perf/c4_tps: baseline: missing in baseline");
  });

  test("R3 folds newlines and escapes pipes in an unavailable reason", () => {
    const candidateReason =
      "prefill_4k_tps failed: /v1/completions HTTP 502: <html>" + "\n  " + "<body>bad | gw</body>";
    const diffs = diffFor(
      { prefill_4k_tps: unavailableMetric("oom") },
      { prefill_4k_tps: unavailableMetric(candidateReason) },
    );
    const lines = renderPerfDiffMd(diffs, meta).split("\n");
    const expected =
      "- perf/prefill_4k_tps: baseline: oom; candidate: prefill_4k_tps failed: " +
      "/v1/completions HTTP 502: <html> <body>bad \\| gw</body>";

    expect(lines).toContain(expected);
    const bullet = lines.find((line) => line.startsWith("- perf/prefill_4k_tps:"));
    expect((bullet?.match(/\\/g) ?? []).length).toBe(1);
    expect(lines.some((line) => line.startsWith("  <body>"))).toBe(false);
  });

  test("R4 lists unavailable bullets in metric-table order", () => {
    const diffs = diffFor(
      {
        decode_tps: okMetric(50),
        prefill_4k_tps: okMetric(10),
        c4_tps: okMetric(30),
      },
      { decode_tps: okMetric(50) },
    );
    const lines = renderPerfDiffMd(diffs, meta).split("\n");
    const c4Index = lines.indexOf("- perf/c4_tps: candidate: missing in candidate");
    const prefillIndex = lines.indexOf("- perf/prefill_4k_tps: candidate: missing in candidate");

    expect(c4Index).toBeGreaterThanOrEqual(0);
    expect(prefillIndex).toBeGreaterThanOrEqual(0);
    expect(c4Index).toBeLessThan(prefillIndex);
    expect(lines.some((line) => line.startsWith("- perf/decode_tps"))).toBe(false);
  });

  test("R5 lists a metric with no known direction", () => {
    const diffs = diffFor({ mystery_ms: okMetric(1) }, { mystery_ms: okMetric(1) });
    const lines = renderPerfDiffMd(diffs, meta).split("\n");

    expect(lines).toContain("- perf/mystery_ms: no direction for metric mystery_ms");
  });

  test("R6 places the unavailable section before the provenance table", () => {
    const diffs = diffFor(
      { prefill_64k_tps: okMetric(100) },
      { prefill_64k_tps: unavailableMetric("prompt over ctx") },
    );
    const provenanceMeta: PerfDiffMeta = {
      ...meta,
      provenance: [
        { field: "host", baseline: "h1", candidate: "h1", verdict: "same", reason: null },
      ],
    };
    const md = renderPerfDiffMd(diffs, provenanceMeta);
    const metricIndex = md.indexOf("| perf | prefill_64k_tps |");
    const unavailableIndex = md.indexOf("Unavailable metrics:");
    const provenanceIndex = md.indexOf("| Provenance | Baseline | Candidate | Verdict |");

    expect(metricIndex).toBeGreaterThanOrEqual(0);
    expect(unavailableIndex).toBeGreaterThan(metricIndex);
    expect(provenanceIndex).toBeGreaterThan(unavailableIndex);
    expect(md).toContain(
      "- perf/prefill_64k_tps: candidate: prompt over ctx\n" +
        "\n" +
        "| Provenance | Baseline | Candidate | Verdict |\n" +
        "|---|---|---|---|\n",
    );
  });

  test(
    "R7 end-to-end markdown output lists unavailable reasons without failing the diff",
    () => {
      seed(dbPath, [
        ...metricRows("base", "m", "llamacpp", {
          decode_tps: okMetric(50),
          prefill_64k_tps: okMetric(100),
        }),
        ...metricRows("cand", "m", "gufo", {
          decode_tps: okMetric(50),
          prefill_64k_tps: unavailableMetric("prompt over ctx"),
        }),
      ]);
      const result = run(["--db", dbPath, "--base", "base", "--candidate", "cand"]);

      expect(result.stdout).toContain(
        "\nUnavailable metrics:\n- perf/prefill_64k_tps: candidate: prompt over ctx\n",
      );
      expect(result.exitCode).toBe(0);
    },
    SPAWN_TIMEOUT_MS,
  );

  test("G1 emits no unavailable section when every metric is available", () => {
    const diffs = diffFor(
      { decode_tps: okMetric(50), prefill_4k_tps: okMetric(100) },
      { decode_tps: okMetric(60), prefill_4k_tps: okMetric(100) },
    );
    const md = renderPerfDiffMd(diffs, meta);

    expect(md).toBe(
      "baseline: base (m, llamacpp)\n" +
        "candidate: cand (m, gufo)\n" +
        "\n" +
        "| Suite | Metric | Baseline | Candidate | Delta | Verdict |\n" +
        "|---|---|---|---|---|---|\n" +
        "| perf | decode_tps | 50.00 | 60.00 | 10.00 | improved |\n" +
        "| perf | prefill_4k_tps | 100.00 | 100.00 | 0.00 | unchanged |\n",
    );
    expect(md).not.toContain("Unavailable metrics:");
  });

  test("G2 keeps the JSON output shape unchanged", () => {
    const diffs = diffFor(
      { prefill_64k_tps: okMetric(100) },
      { prefill_64k_tps: unavailableMetric("prompt over ctx") },
    );
    const out = renderPerfDiffJson(diffs, meta);
    const parsed = JSON.parse(out) as PerfDiffJsonDoc;
    const first = parsed.diffs[0]!;

    expect(out).not.toContain("Unavailable metrics");
    expect(out.endsWith("\n")).toBe(true);
    expect(Object.keys(parsed)).toEqual(["baseline", "candidate", "diffs", "provenance"]);
    expect(parsed.baseline).toBe("base");
    expect(parsed.candidate).toBe("cand");
    expect(parsed.diffs).toHaveLength(1);
    expect(Object.keys(first).sort()).toEqual([
      "baseline",
      "candidate",
      "delta",
      "metric_name",
      "reason",
      "suite_name",
      "verdict",
    ]);
    expect(first.reason).toBe("candidate: prompt over ctx");
    expect(first.verdict).toBe("unavailable");
    expect(first.delta).toBeNull();
    expect(parsed.provenance).toEqual([]);
  });
});
