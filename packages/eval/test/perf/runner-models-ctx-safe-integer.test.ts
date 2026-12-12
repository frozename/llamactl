import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfEngineClient } from "../../src/perf/client.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { runPerfSuite } from "../../src/perf/runner.js";

const PROVENANCE: EvalProvenance = {
  engine: "llamacpp",
  engine_version: "b1-mtp",
  engine_commit: "0123abcd",
  binary_sha256: "ab".repeat(32),
  gguf_sha256: "cd".repeat(32),
  hf_revision: "main@deadbeef",
  quant: "Q4_K_M",
  ctx: null,
  flags: [],
  host: "test-host",
  unavailable: { ctx: "not declared in this test" },
};

const PREFILL_METRICS = [
  "prefill_4k_tps",
  "prefill_16k_tps",
  "prefill_32k_tps",
  "prefill_64k_tps",
] as const;

interface StubbedRun {
  rows: PerfRunRow[];
  listModelsCalls: number;
  tokenizeCalls: number;
  streamCompletionCalls: number;
}

function metricOf(rows: PerfRunRow[], name: string): MetricValue {
  const row = rows.find((r) => r.metric_name === name);
  if (row === undefined) throw new Error(`missing perf metric ${name}`);
  return row.metric;
}

function expectAllPrefill(rows: PerfRunRow[], expected: MetricValue): void {
  for (const name of PREFILL_METRICS) {
    expect(metricOf(rows, name), name).toEqual(expected);
  }
}

function unavailable(reason: string): MetricValue {
  return { value: null, status: "unavailable", reason };
}

function entryReason(id: string): MetricValue {
  return unavailable(
    `model context unknown: the /v1/models entry '${id}' has no positive context_length, max_model_len, meta.n_ctx or meta.n_ctx_train`,
  );
}

async function runWithModelsPayload(
  db: Database,
  runId: string,
  payload: unknown,
  opts: { ctx?: number; prefillReason?: string } = {},
): Promise<StubbedRun> {
  let listModelsCalls = 0;
  let tokenizeCalls = 0;
  let streamCompletionCalls = 0;
  const client: PerfEngineClient = {
    listModels: () => {
      listModelsCalls += 1;
      return Promise.resolve(payload);
    },
    tokenize: (content) => {
      tokenizeCalls += 1;
      return Promise.resolve(Array.from(content).map((piece, id) => ({ id, piece })));
    },
    streamCompletion: ({ prompt }) => {
      streamCompletionCalls += 1;
      return Promise.resolve({
        ttftMs: 100,
        completionTokens: 1,
        promptTokens: prompt.length,
        final: { timings: { prompt_per_second: 1000 } },
      });
    },
    streamChat: () =>
      Promise.resolve({
        ttftMs: 10,
        completionTokens: 16,
        promptTokens: 8,
        final: { timings: { predicted_per_second: 50 } },
      }),
  };

  await runPerfSuite(db, {
    run_id: runId,
    model_name: "target-model",
    provenance: PROVENANCE,
    client,
    clock: { now: () => 0 },
    slots: null,
    decodeTokens: 16,
    concurrencyPromptWords: 8,
    loadReason: "load not measured in this test",
    started_at: "2026-11-28T00:00:00.000Z",
    host_machine: "test-host",
    ...(opts.ctx === undefined ? {} : { ctx: opts.ctx }),
    ...(opts.prefillReason === undefined ? {} : { prefillReason: opts.prefillReason }),
  });

  return {
    rows: listPerfRuns(db, { run_id: runId }),
    listModelsCalls,
    tokenizeCalls,
    streamCompletionCalls,
  };
}

describe("#521 perf /v1/models context counts only as a positive safe integer", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  test("S1: a fractional context_length is skipped as unknown", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-fractional-length", {
      object: "list",
      data: [{ id: "target-model", context_length: 4096.5 }],
    });

    expectAllPrefill(result.rows, entryReason("target-model"));
    expect(result.tokenizeCalls).toBe(0);
    expect(result.streamCompletionCalls).toBe(0);
  });

  test("S2: a finite but unsafe max_model_len is skipped as unknown", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unsafe-max-model-len", {
      object: "list",
      data: [{ id: "target-model", max_model_len: 1e300 }],
    });

    expectAllPrefill(result.rows, entryReason("target-model"));
    expect(result.tokenizeCalls).toBe(0);
    expect(result.streamCompletionCalls).toBe(0);
  });

  test("S3: an integer meta.n_ctx outside the safe-integer range is skipped as unknown", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unsafe-meta-n-ctx", {
      object: "list",
      data: [{ id: "target-model", meta: { n_ctx: 2 ** 53 } }],
    });

    expectAllPrefill(result.rows, entryReason("target-model"));
    expect(result.tokenizeCalls).toBe(0);
    expect(result.streamCompletionCalls).toBe(0);
  });

  test("S4: a fractional context_length falls through to a safe meta.n_ctx", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-fractional-falls-through", {
      object: "list",
      data: [{ id: "target-model", context_length: 65536.5, meta: { n_ctx: 8192 } }],
    });

    expect(metricOf(result.rows, "prefill_4k_tps").status).toBe("ok");
    for (const [name, tokens] of [
      ["prefill_16k_tps", 16384],
      ["prefill_32k_tps", 32768],
      ["prefill_64k_tps", 65536],
    ] as const) {
      expect(metricOf(result.rows, name), name).toEqual(
        unavailable(`prefill ${String(tokens)} tokens exceeds model context 8192`),
      );
    }
  });

  test("S5: control: a positive safe-integer context_length still bounds prefill sizes", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-safe-integer-control", {
      object: "list",
      data: [{ id: "target-model", context_length: 8192 }],
    });

    expect(metricOf(result.rows, "prefill_4k_tps").status).toBe("ok");
    expect(metricOf(result.rows, "prefill_16k_tps")).toEqual(
      unavailable("prefill 16384 tokens exceeds model context 8192"),
    );
  });
});
