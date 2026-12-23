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

const NO_MATCH_U1 =
  "model context unknown: /v1/models lists 2 models and none has id 'target-model'";
const NO_DATA_ARRAY = "model context unknown: /v1/models returned no data array";
const NO_MODELS = "model context unknown: /v1/models lists no models";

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

describe("#521 perf model-context unknown reasons name their cause", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  test("U1: several object entries with no id match name the count and missing id", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unknown-no-match", {
      object: "list",
      data: [
        { id: "a", context_length: 131072 },
        { id: "b", max_model_len: 131072 },
      ],
    });

    expectAllPrefill(result.rows, unavailable(NO_MATCH_U1));
    expect(result.tokenizeCalls).toBe(0);
    expect(result.streamCompletionCalls).toBe(0);
  });

  test("U2: a matching entry without positive context fields never borrows another model's context", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unknown-match-empty", {
      object: "list",
      data: [
        { id: "other-model", context_length: 131072 },
        { id: "target-model", object: "model" },
      ],
    });

    expectAllPrefill(result.rows, entryReason("target-model"));
  });

  test("U3: a single alias entry without positive context fields names the alias entry", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unknown-alias-empty", {
      object: "list",
      data: [{ id: "local", object: "model" }],
    });

    expectAllPrefill(result.rows, entryReason("local"));
  });

  test("U4: non-positive and non-numeric context fields do not count as context", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unknown-invalid-fields", {
      object: "list",
      data: [
        {
          id: "target-model",
          context_length: 0,
          max_model_len: -1,
          meta: { n_ctx: "4096", n_ctx_train: null },
        },
      ],
    });

    expectAllPrefill(result.rows, entryReason("target-model"));
  });

  test("U5: an empty data array lists no models", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unknown-empty-data", {
      object: "list",
      data: [],
    });

    expectAllPrefill(result.rows, unavailable(NO_MODELS));
  });

  test("U6: non-object data entries are not models", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unknown-non-object-data", {
      object: "list",
      data: ["x", null, 7],
    });

    expectAllPrefill(result.rows, unavailable(NO_MODELS));
  });

  test("U7: an object payload without a data array names the missing array", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unknown-missing-data", {
      object: "list",
    });

    expectAllPrefill(result.rows, unavailable(NO_DATA_ARRAY));
  });

  test("U8: a bare array payload names the missing data array", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unknown-bare-array", []);

    expectAllPrefill(result.rows, unavailable(NO_DATA_ARRAY));
  });

  test("U9: the no-match count names object entries only, not non-object data items", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unknown-no-match-mixed", {
      object: "list",
      data: [{ id: "a" }, { id: "b" }, "x", null],
    });

    expectAllPrefill(result.rows, unavailable(NO_MATCH_U1));
  });

  test("U10: a single entry without an id names it as 'undefined'", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-unknown-entry-no-id", {
      object: "list",
      data: [{ object: "model" }],
    });

    expectAllPrefill(result.rows, entryReason("undefined"));
  });

  test("G1: non-object entries do not hide a matching entry with a positive context", async () => {
    const result = await runWithModelsPayload(db, "run-ctx-known-after-non-object", {
      object: "list",
      data: ["x", { id: "target-model", context_length: 131072 }],
    });

    expect(metricOf(result.rows, "prefill_4k_tps")).toEqual({ value: 1000, status: "ok" });
  });

  test("G2: an explicit prefill reason wins over an unknown model context", async () => {
    const result = await runWithModelsPayload(
      db,
      "run-ctx-unknown-prefill-reason",
      {
        object: "list",
        data: [
          { id: "a", context_length: 131072 },
          { id: "b", max_model_len: 131072 },
        ],
      },
      { prefillReason: "prefill-reason-Q" },
    );

    expectAllPrefill(result.rows, unavailable("prefill-reason-Q"));
  });

  test("G3: an explicit suite ctx resolves context without reading /v1/models", async () => {
    const result = await runWithModelsPayload(
      db,
      "run-ctx-explicit-skips-models",
      { object: "list", data: [] },
      { ctx: 131072 },
    );

    expect(metricOf(result.rows, "prefill_4k_tps")).toEqual({ value: 1000, status: "ok" });
    expect(result.listModelsCalls).toBe(0);
  });
});
