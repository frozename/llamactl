import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfEngineClient } from "../../src/perf/client.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { createHttpPerfEngineClient } from "../../src/perf/client.js";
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

function createCountingClient(listModels: PerfEngineClient["listModels"]): {
  client: PerfEngineClient;
  counts: {
    tokenizeCalls: number;
    streamCompletionCalls: number;
  };
} {
  const counts = {
    tokenizeCalls: 0,
    streamCompletionCalls: 0,
  };
  const client: PerfEngineClient = {
    listModels,
    tokenize: (content) => {
      counts.tokenizeCalls += 1;
      return Promise.resolve(Array.from(content).map((piece, id) => ({ id, piece })));
    },
    streamCompletion: ({ prompt }) => {
      counts.streamCompletionCalls += 1;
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
  return { client, counts };
}

async function runWithClient(
  db: Database,
  runId: string,
  client: PerfEngineClient,
  opts: { prefillReason?: string } = {},
): Promise<PerfRunRow[]> {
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
    ...(opts.prefillReason === undefined ? {} : { prefillReason: opts.prefillReason }),
  });
  return listPerfRuns(db, { run_id: runId });
}

async function runWithModelsClient(
  db: Database,
  runId: string,
  listModels: PerfEngineClient["listModels"],
  opts: { prefillReason?: string } = {},
): Promise<StubbedRun> {
  const { client, counts } = createCountingClient(listModels);
  const rows = await runWithClient(db, runId, client, opts);
  return { rows, ...counts };
}

function modelsFailureReason(message: string): MetricValue {
  return {
    value: null,
    status: "unavailable",
    reason: `model context unknown: /v1/models failed: ${message}`,
  };
}

describe("#521 perf prefill records why /v1/models gave no context", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  test("F1: a rejected /v1/models read records the failure message and skips prefill engine calls", async () => {
    const result = await runWithModelsClient(db, "run-models-list-rejected", () =>
      Promise.reject(new Error("listModels HTTP 503: loading model")),
    );

    expectAllPrefill(result.rows, modelsFailureReason("listModels HTTP 503: loading model"));
    expect(result.tokenizeCalls).toBe(0);
    expect(result.streamCompletionCalls).toBe(0);
    expect(metricOf(result.rows, "decode_tps")).toEqual({ value: 50, status: "ok" });
  });

  test("F2: a synchronous non-Error /v1/models throw is stringified in the prefill reason", async () => {
    const result = await runWithModelsClient(db, "run-models-list-throws-string", () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the non-Error throw is the case under test.
      throw "socket closed";
    });

    expectAllPrefill(result.rows, modelsFailureReason("socket closed"));
    expect(result.tokenizeCalls).toBe(0);
    expect(result.streamCompletionCalls).toBe(0);
  });

  test("F3: the real HTTP client carries a non-OK /v1/models body into the prefill reason", async () => {
    const fetchImpl = (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "http://engine.test/v1/models") {
        return Promise.resolve(new Response("loading", { status: 503 }));
      }
      return Promise.reject(new Error(`unexpected engine request: ${url}`));
    };
    const client = createHttpPerfEngineClient("http://engine.test", {
      clock: { now: () => 0 },
      model: "target-model",
      fetchImpl: fetchImpl as typeof fetch,
    });

    const rows = await runWithClient(db, "run-models-list-http-503", client);

    expect(metricOf(rows, "prefill_4k_tps")).toEqual(
      modelsFailureReason("listModels HTTP 503: loading"),
    );
  });

  test("G1: several non-matching /v1/models entries name the missing model id, not a /v1/models failure", async () => {
    const result = await runWithModelsClient(db, "run-models-list-no-target", () =>
      Promise.resolve({
        object: "list",
        data: [
          { id: "a", context_length: 131072 },
          { id: "b", max_model_len: 131072 },
        ],
      }),
    );

    const metric = metricOf(result.rows, "prefill_4k_tps");
    if (metric.status === "unavailable") {
      expect(metric.reason).not.toContain("/v1/models failed");
    }
    expectAllPrefill(result.rows, {
      value: null,
      status: "unavailable",
      reason: "model context unknown: /v1/models lists 2 models and none has id 'target-model'",
    });
  });

  test("G2: an explicit prefill reason still wins over a /v1/models failure", async () => {
    const result = await runWithModelsClient(
      db,
      "run-models-list-prefill-reason",
      () => Promise.reject(new Error("listModels HTTP 503: loading model")),
      { prefillReason: "prefill-reason-Q" },
    );

    expectAllPrefill(result.rows, {
      value: null,
      status: "unavailable",
      reason: "prefill-reason-Q",
    });
  });
});
