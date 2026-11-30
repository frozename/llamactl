import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";

import { insertPerfRun } from "../../src/matrix/store.js";
import {
  diffPerfRuns,
  type PerfDiffMeta,
  type PerfProvenanceDiff,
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

interface PerfDiffJsonDoc {
  baseline: string;
  candidate: string;
  diffs: unknown[];
  provenance: unknown[];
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
    provenance: {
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
    },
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

function e2eBaseProvenance(): EvalProvenance {
  return {
    engine: "llamacpp",
    engine_version: "b6000",
    engine_commit: "abc1234",
    binary_sha256: "a".repeat(64),
    gguf_sha256: "c".repeat(64),
    hf_revision: null,
    quant: "Q4_K_M",
    ctx: 65536,
    flags: [],
    host: "h1",
    unavailable: {},
  };
}

function e2eCandProvenance(): EvalProvenance {
  return {
    engine: "gufo",
    engine_version: "b6000",
    engine_commit: "def4567",
    binary_sha256: "b".repeat(64),
    gguf_sha256: null,
    hf_revision: null,
    quant: "Q4_K_M",
    ctx: 65536,
    flags: ["-ngl", "99"],
    host: "h1",
    unavailable: { gguf_sha256: "no --gguf given" },
  };
}

function seedPair(
  path: string,
  baseProvenance: EvalProvenance,
  candProvenance: EvalProvenance,
  baseValue = 50,
  candValue = 50,
): void {
  const db = new Database(path);
  try {
    const sides: [string, EvalProvenance, number][] = [
      ["base", baseProvenance, baseValue],
      ["cand", candProvenance, candValue],
    ];
    for (const [runId, provenance, value] of sides) {
      insertPerfRun(db, {
        run_id: runId,
        model_name: "m",
        suite_name: "perf",
        metric_name: "decode_tps",
        metric: okMetric(value),
        provenance,
        started_at: "2026-11-01T00:00:00Z",
        host_machine: "h1",
      });
    }
  } finally {
    db.close();
  }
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

function unavailableProvenanceMeta(provenance: PerfProvenanceDiff[]): PerfDiffMeta {
  return { ...meta, provenance };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "perf-diff-provenance-reasons-"));
  dbPath = join(tmp, "perf.sqlite");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("perf/diff markdown unavailable provenance reasons", () => {
  test("R1 lists every unavailable provenance reason after the table", () => {
    const diffs = diffFor({ decode_tps: okMetric(50) }, { decode_tps: okMetric(50) });
    const md = renderPerfDiffMd(
      diffs,
      unavailableProvenanceMeta([
        {
          field: "engine",
          baseline: "llamacpp",
          candidate: "llamacpp",
          verdict: "same",
          reason: null,
        },
        {
          field: "engine_commit",
          baseline: null,
          candidate: null,
          verdict: "unavailable",
          reason: "baseline: not recorded; candidate: not recorded",
        },
        {
          field: "gguf_sha256",
          baseline: "c".repeat(64),
          candidate: null,
          verdict: "unavailable",
          reason: "candidate: no --gguf given",
        },
        { field: "host", baseline: "h1", candidate: "h1", verdict: "same", reason: null },
      ]),
    );

    expect(md).toContain(
      "| host | h1 | h1 | same |\n" +
        "\n" +
        "Unavailable provenance:\n" +
        "- engine_commit: baseline: not recorded; candidate: not recorded\n" +
        "- gguf_sha256: candidate: no --gguf given\n",
    );
    expect(md.endsWith("- gguf_sha256: candidate: no --gguf given\n")).toBe(true);
  });

  test("R2 places unavailable provenance after the provenance table", () => {
    const diffs = diffFor(
      { prefill_64k_tps: okMetric(100) },
      { prefill_64k_tps: unavailableMetric("prompt over ctx") },
    );
    const md = renderPerfDiffMd(
      diffs,
      unavailableProvenanceMeta([
        {
          field: "engine_commit",
          baseline: null,
          candidate: null,
          verdict: "unavailable",
          reason: "baseline: not recorded; candidate: not recorded",
        },
      ]),
    );
    const unavailableMetricsIndex = md.indexOf("Unavailable metrics:");
    const provenanceTableIndex = md.indexOf("| Provenance | Baseline | Candidate | Verdict |");
    const unavailableProvenanceIndex = md.indexOf("Unavailable provenance:");

    expect(unavailableMetricsIndex).toBeGreaterThanOrEqual(0);
    expect(provenanceTableIndex).toBeGreaterThan(unavailableMetricsIndex);
    expect(unavailableProvenanceIndex).toBeGreaterThan(provenanceTableIndex);
  });

  test("R3 folds newlines and escapes pipes in a provenance reason", () => {
    const md = renderPerfDiffMd(
      [],
      unavailableProvenanceMeta([
        {
          field: "host",
          baseline: null,
          candidate: null,
          verdict: "unavailable",
          reason: "a|b\nc",
        },
      ]),
    );

    expect(md).toContain("- host: a\\|b c");
  });

  test("R4 renders a missing provenance reason as no reason recorded", () => {
    const md = renderPerfDiffMd(
      [],
      unavailableProvenanceMeta([
        { field: "ctx", baseline: null, candidate: 32768, verdict: "unavailable", reason: null },
      ]),
    );

    expect(md).toContain("- ctx: no reason recorded");
  });

  test(
    "R5 end-to-end markdown output lists unavailable provenance reasons in field order",
    () => {
      seedPair(dbPath, e2eBaseProvenance(), e2eCandProvenance());
      const result = run(["--db", dbPath, "--base", "base", "--candidate", "cand"]);

      expect(result.stdout).toContain(
        "\nUnavailable provenance:\n" +
          "- gguf_sha256: candidate: no --gguf given\n" +
          "- hf_revision: baseline: not recorded; candidate: not recorded\n",
      );
      expect(result.exitCode).toBe(0);
    },
    SPAWN_TIMEOUT_MS,
  );

  test("G1 emits no unavailable provenance section when none is unavailable", () => {
    const diffs = diffFor(
      { decode_tps: okMetric(50), prefill_4k_tps: okMetric(100) },
      { decode_tps: okMetric(60), prefill_4k_tps: okMetric(100) },
    );
    const allSame = renderPerfDiffMd(
      diffs,
      unavailableProvenanceMeta([
        {
          field: "engine",
          baseline: "llamacpp",
          candidate: "llamacpp",
          verdict: "same",
          reason: null,
        },
        { field: "host", baseline: "h1", candidate: "h1", verdict: "same", reason: null },
      ]),
    );
    expect(allSame).not.toContain("Unavailable provenance:");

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
    expect(md).not.toContain("Unavailable provenance:");
  });

  test("G2 keeps the JSON output shape unchanged", () => {
    const diffs = diffFor({ decode_tps: okMetric(50) }, { decode_tps: okMetric(50) });
    const out = renderPerfDiffJson(
      diffs,
      unavailableProvenanceMeta([
        {
          field: "gguf_sha256",
          baseline: "c".repeat(64),
          candidate: null,
          verdict: "unavailable",
          reason: "candidate: no --gguf given",
        },
      ]),
    );
    const parsed = JSON.parse(out) as PerfDiffJsonDoc;

    expect(out).not.toContain("Unavailable provenance");
    expect(Object.keys(parsed)).toEqual(["baseline", "candidate", "diffs", "provenance"]);
  });

  test(
    "G3 keeps a regressed metric exit code with unavailable provenance",
    () => {
      seedPair(dbPath, e2eBaseProvenance(), e2eCandProvenance(), 50, 40);
      const result = run(["--db", dbPath, "--base", "base", "--candidate", "cand"]);

      expect(result.stdout).toContain("| perf | decode_tps | 50.00 | 40.00 | -10.00 | regressed |");
      expect(result.exitCode).toBe(3);
    },
    SPAWN_TIMEOUT_MS,
  );
});
