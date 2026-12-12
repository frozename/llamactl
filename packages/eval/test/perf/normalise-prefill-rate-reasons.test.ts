import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfEngineClient } from "../../src/perf/client.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { normalisePrefillTps } from "../../src/perf/normalise.js";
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

function prefillReason(field: string, shown: string): string {
  return `engine reported ${field} ${shown}; a prefill rate must be a positive number`;
}

function derivedPrefillReason(shownMs: string, shownTokens: string): string {
  return `engine reported usage.gufo.prefill_ms ${shownMs} and usage.prompt_tokens ${shownTokens}; deriving a prefill rate needs both to be positive numbers`;
}

function fallbackPrefillReason(shownTtft: string, shownTokens: string): string {
  return `time to first token ${shownTtft} ms for ${shownTokens} prompt tokens; deriving a prefill rate needs both to be positive numbers`;
}

function expectPrefill(payload: unknown, expected: MetricValue): void {
  expect(normalisePrefillTps(payload)).toEqual(expected);
}

function expectPrefillWithFallback(
  payload: unknown,
  fallback: { promptTokens: number; ttftMs: number },
  expected: MetricValue,
): void {
  expect(normalisePrefillTps(payload, fallback)).toEqual(expected);
}

function expectPrefillUnavailable(payload: unknown, reason: string): void {
  expectPrefill(payload, { value: null, status: "unavailable", reason });
}

function expectPrefillUnavailableWithFallback(
  payload: unknown,
  fallback: { promptTokens: number; ttftMs: number },
  reason: string,
): void {
  expectPrefillWithFallback(payload, fallback, { value: null, status: "unavailable", reason });
}

function metricOf(rows: PerfRunRow[], name: string): MetricValue {
  const row = rows.find((r) => r.metric_name === name);
  if (row === undefined) throw new Error(`missing perf metric ${name}`);
  return row.metric;
}

describe("#521 normalisePrefillTps prefill-rate reasons", () => {
  test("P1 zero timings.prompt_per_second names the invalid engine rate", () => {
    expectPrefillUnavailable(
      { timings: { prompt_per_second: 0 } },
      prefillReason("timings.prompt_per_second", "0"),
    );
  });

  test("P2 negative timings.prompt_per_second names the invalid engine rate", () => {
    expectPrefillUnavailable(
      { timings: { prompt_per_second: -5 } },
      prefillReason("timings.prompt_per_second", "-5"),
    );
  });

  test("P3 string usage.prompt_tokens_per_second keeps its JSON spelling", () => {
    expectPrefillUnavailable(
      { usage: { prompt_tokens_per_second: "900" } },
      prefillReason("usage.prompt_tokens_per_second", '"900"'),
    );
  });

  test("P4 zero usage.gufo.prefill_ms blocks the derived prefill rate", () => {
    expectPrefillUnavailable(
      { usage: { prompt_tokens: 900, gufo: { prefill_ms: 0 } } },
      derivedPrefillReason("0", "900"),
    );
  });

  test("P5 missing usage.prompt_tokens blocks the derived prefill rate", () => {
    expectPrefillUnavailable(
      { usage: { gufo: { prefill_ms: 1000 } } },
      derivedPrefillReason("1000", "absent"),
    );
  });

  test("P6 the first invalid prefill-rate source wins the recorded reason", () => {
    expectPrefillUnavailable(
      {
        timings: { prompt_per_second: 0 },
        usage: { prompt_tokens_per_second: -1 },
      },
      prefillReason("timings.prompt_per_second", "0"),
    );
  });

  test("P7 a non-positive TTFT fallback names both fallback inputs", () => {
    expectPrefillUnavailableWithFallback(
      {},
      { promptTokens: 4096, ttftMs: 0 },
      fallbackPrefillReason("0", "4096"),
    );
  });

  test("P7b a zero TTFT fallback prompt-token count names both fallback inputs", () => {
    expectPrefillUnavailableWithFallback(
      {},
      { promptTokens: 0, ttftMs: 500 },
      fallbackPrefillReason("500", "0"),
    );
  });

  test("P7c a negative TTFT fallback prompt-token count names both fallback inputs", () => {
    expectPrefillUnavailableWithFallback(
      {},
      { promptTokens: -450, ttftMs: 500 },
      fallbackPrefillReason("500", "-450"),
    );
  });

  test("P8 an invalid engine field beats an invalid TTFT fallback", () => {
    expectPrefillUnavailableWithFallback(
      { timings: { prompt_per_second: 0 } },
      { promptTokens: 4096, ttftMs: 0 },
      prefillReason("timings.prompt_per_second", "0"),
    );
  });

  test("G1 a later valid prefill-rate source still wins", () => {
    expectPrefill(
      {
        timings: { prompt_per_second: 0 },
        usage: { prompt_tokens_per_second: 42 },
      },
      { value: 42, status: "ok" },
    );
  });

  test("G2 a valid TTFT fallback still wins over an invalid engine field", () => {
    expectPrefillWithFallback(
      { timings: { prompt_per_second: 0 } },
      { promptTokens: 450, ttftMs: 500 },
      { value: 900, status: "ok" },
    );
  });

  test("G3 an empty payload keeps the generic no-rate reason", () => {
    expectPrefillUnavailable({}, "engine reports no prefill rate");
  });

  test("G4 null prefill-rate fields count as absent", () => {
    expectPrefillUnavailable(
      { timings: { prompt_per_second: null } },
      "engine reports no prefill rate",
    );
    expectPrefillUnavailable(
      { usage: { prompt_tokens_per_second: null } },
      "engine reports no prefill rate",
    );
    expectPrefillUnavailable(
      { usage: { prompt_tokens: 900, gufo: { prefill_ms: null } } },
      "engine reports no prefill rate",
    );
  });

  test("G5 plain OpenAI prompt_tokens alone is not a rate source", () => {
    expectPrefillUnavailable({ usage: { prompt_tokens: 900 } }, "engine reports no prefill rate");
  });
});

describe("#521 runPerfSuite records prefill-rate reasons", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  function clientWithCompletion(
    streamCompletion: PerfEngineClient["streamCompletion"],
  ): PerfEngineClient {
    return {
      listModels: () => Promise.resolve({ object: "list", data: [] }),
      tokenize: (content) =>
        Promise.resolve(Array.from(content).map((piece, id) => ({ id, piece }))),
      streamCompletion,
      streamChat: () =>
        Promise.resolve({
          ttftMs: 10,
          completionTokens: 16,
          promptTokens: 8,
          final: {
            timings: { predicted_per_second: 64 },
            usage: { completion_tokens: 16 },
          },
        }),
    };
  }

  async function runSuite(runId: string, client: PerfEngineClient): Promise<PerfRunRow[]> {
    await runPerfSuite(db, {
      run_id: runId,
      model_name: "target-model",
      provenance: PROVENANCE,
      client,
      clock: { now: () => 0 },
      slots: null,
      ctx: 100000,
      decodeTokens: 16,
      concurrencyPromptWords: 8,
      loadReason: "load not measured in this test",
      started_at: "2026-11-28T00:00:00.000Z",
      host_machine: "test-host",
    });
    return listPerfRuns(db, { run_id: runId });
  }

  test("P9 the stored prefill_4k_tps reason names the invalid timings rate", async () => {
    const runId = "run-perf-prefill-rate-reason";
    const client = clientWithCompletion(({ prompt }) =>
      Promise.resolve({
        ttftMs: null,
        completionTokens: 1,
        promptTokens: prompt.length,
        final: { timings: { prompt_per_second: 0 } },
      }),
    );

    const rows = await runSuite(runId, client);
    expect(metricOf(rows, "prefill_4k_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: prefillReason("timings.prompt_per_second", "0"),
    });
  });

  test("P10 the stored prefill_4k_tps reason names the invalid TTFT fallback", async () => {
    const runId = "run-perf-prefill-fallback-reason";
    const client = clientWithCompletion(({ prompt }) =>
      Promise.resolve({
        ttftMs: 0,
        completionTokens: 1,
        promptTokens: prompt.length,
        final: {},
      }),
    );

    const rows = await runSuite(runId, client);
    expect(metricOf(rows, "prefill_4k_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: fallbackPrefillReason("0", "4096"),
    });
  });
});
