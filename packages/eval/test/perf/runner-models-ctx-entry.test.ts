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

async function runWithModelsPayload(
  db: Database,
  runId: string,
  data: readonly unknown[],
): Promise<StubbedRun> {
  let tokenizeCalls = 0;
  let streamCompletionCalls = 0;
  const client: PerfEngineClient = {
    listModels: () => Promise.resolve({ object: "list", data }),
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
  });

  return {
    rows: listPerfRuns(db, { run_id: runId }),
    tokenizeCalls,
    streamCompletionCalls,
  };
}

describe("#521 perf ctx comes from the model's own /v1/models entry", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  test("C1: a multi-model engine uses the target model's own context_length", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-target-entry", [
      { id: "other-model", context_length: 8192 },
      { id: "target-model", context_length: 131072 },
    ]);

    expectAllPrefill(result.rows, { value: 1000, status: "ok" });
  });

  test("C2: no matching entry names the listed ids count and the missing id", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-no-match", [
      { id: "a", context_length: 131072 },
      { id: "b", max_model_len: 131072 },
    ]);

    expectAllPrefill(result.rows, {
      value: null,
      status: "unavailable",
      reason: "model context unknown: /v1/models lists 2 models and none has id 'target-model'",
    });
    expect(result.tokenizeCalls).toBe(0);
    expect(result.streamCompletionCalls).toBe(0);
  });

  test("C3: a matching entry without context fields never borrows another model's context", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-match-without-context", [
      { id: "other-model", context_length: 131072 },
      { id: "target-model", object: "model" },
    ]);

    expectAllPrefill(result.rows, {
      value: null,
      status: "unavailable",
      reason:
        "model context unknown: the /v1/models entry 'target-model' has no positive context_length, max_model_len, meta.n_ctx or meta.n_ctx_train",
    });
  });

  test("C4: a single non-matching entry is the llama-server alias fallback", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-single-alias", [
      { id: "local", object: "model", meta: { n_ctx_train: 8192 } },
    ]);

    expect(metricOf(result.rows, "prefill_4k_tps")).toEqual({ value: 1000, status: "ok" });
    expect(metricOf(result.rows, "prefill_16k_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "prefill 16384 tokens exceeds model context 8192",
    });
  });

  test("C5: the target model's meta.n_ctx supplies the context", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-target-meta", [
      { id: "target-model", meta: { n_ctx: 131072 } },
    ]);

    expectAllPrefill(result.rows, { value: 1000, status: "ok" });
  });
});
