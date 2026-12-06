import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfEngineClient } from "../../src/perf/client.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { normaliseDecodeTps, normalisePrefillTps } from "../../src/perf/normalise.js";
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

function decodeIntegerReason(tokens: number): string {
  return `engine reported usage.completion_tokens ${String(tokens)}; deriving a decode rate needs a positive integer completion token count`;
}

function prefillIntegerReason(tokens: number): string {
  return `engine reported usage.prompt_tokens ${String(tokens)}; deriving a prefill rate needs a positive integer prompt token count`;
}

function fallbackIntegerReason(ttftMs: number, promptTokens: number): string {
  return `time to first token ${String(ttftMs)} ms for ${String(promptTokens)} prompt tokens; deriving a prefill rate needs a positive integer prompt token count`;
}

function derivedDecodeReason(shownMs: string, shownTokens: string): string {
  return `engine reported usage.gufo.decode_ms ${shownMs} and usage.completion_tokens ${shownTokens}; deriving a decode rate needs both to be positive numbers`;
}

function fallbackPrefillReason(shownTtft: string, shownTokens: string): string {
  return `time to first token ${shownTtft} ms for ${shownTokens} prompt tokens; deriving a prefill rate needs both to be positive numbers`;
}

function expectDecode(payload: unknown, expected: MetricValue): void {
  expect(normaliseDecodeTps(payload)).toEqual(expected);
}

function expectDecodeUnavailable(payload: unknown, reason: string): void {
  expectDecode(payload, { value: null, status: "unavailable", reason });
}

function expectPrefill(
  payload: unknown,
  fallback: { promptTokens: number; ttftMs: number } | undefined,
  expected: MetricValue,
): void {
  expect(normalisePrefillTps(payload, fallback)).toEqual(expected);
}

function expectPrefillUnavailable(
  payload: unknown,
  fallback: { promptTokens: number; ttftMs: number } | undefined,
  reason: string,
): void {
  expectPrefill(payload, fallback, { value: null, status: "unavailable", reason });
}

function metricOf(rows: PerfRunRow[], name: string): MetricValue {
  const row = rows.find((r) => r.metric_name === name);
  if (row === undefined) throw new Error(`missing perf metric ${name}`);
  return row.metric;
}

describe("#521 normaliseDecodeTps integer completion token counts", () => {
  test("D1 a fractional completion token count cannot derive a decode rate", () => {
    expectDecodeUnavailable(
      { usage: { completion_tokens: 2.5, gufo: { decode_ms: 2000 } } },
      decodeIntegerReason(2.5),
    );
  });

  test("D2 an unsafe completion token count cannot derive a decode rate", () => {
    expectDecodeUnavailable(
      { usage: { completion_tokens: 9007199254740992, gufo: { decode_ms: 1000 } } },
      decodeIntegerReason(9007199254740992),
    );
  });

  test("G1 an integer completion token count still derives a decode rate", () => {
    expectDecode(
      { usage: { completion_tokens: 100, gufo: { decode_ms: 2000 } } },
      { value: 50, status: "ok" },
    );
  });

  test("G2 zero completion tokens keep the both-positive reason", () => {
    expectDecodeUnavailable(
      { usage: { completion_tokens: 0, gufo: { decode_ms: 2000 } } },
      derivedDecodeReason("2000", "0"),
    );
  });

  test("G3 a negative fractional completion token count keeps the both-positive reason", () => {
    expectDecodeUnavailable(
      { usage: { completion_tokens: -2.5, gufo: { decode_ms: 2000 } } },
      derivedDecodeReason("2000", "-2.5"),
    );
  });

  test("D3 an earlier invalid decode rate field wins over a fractional completion token count", () => {
    expectDecodeUnavailable(
      {
        timings: { predicted_per_second: 0 },
        usage: { completion_tokens: 2.5, gufo: { decode_ms: 2000 } },
      },
      "engine reported timings.predicted_per_second 0; a decode rate must be a positive number",
    );
  });

  test("G4 an invalid decode-ms value still takes precedence over a fractional count", () => {
    expectDecodeUnavailable(
      { usage: { completion_tokens: 2.5, gufo: { decode_ms: 0 } } },
      derivedDecodeReason("0", "2.5"),
    );
  });
});

describe("#521 normalisePrefillTps integer prompt token counts", () => {
  test("P1 a fractional prompt token count cannot derive a prefill rate", () => {
    expectPrefillUnavailable(
      { usage: { prompt_tokens: 900.5, gufo: { prefill_ms: 1000 } } },
      undefined,
      prefillIntegerReason(900.5),
    );
  });

  test("P2 a fractional fallback prompt token count cannot derive a prefill rate", () => {
    expectPrefillUnavailable(
      {},
      { promptTokens: 4096.5, ttftMs: 500 },
      fallbackIntegerReason(500, 4096.5),
    );
  });

  test("P3 a valid TTFT fallback still wins over a fractional usage source", () => {
    expectPrefill(
      { usage: { prompt_tokens: 900.5, gufo: { prefill_ms: 1000 } } },
      { promptTokens: 450, ttftMs: 500 },
      { value: 900, status: "ok" },
    );
  });

  test("P4 the first invalid prompt token count wins the recorded reason", () => {
    expectPrefillUnavailable(
      { usage: { prompt_tokens: 900.5, gufo: { prefill_ms: 1000 } } },
      { promptTokens: 4096, ttftMs: 0 },
      prefillIntegerReason(900.5),
    );
  });

  test("P5 an earlier invalid prefill rate field wins over a fractional prompt token count", () => {
    expectPrefillUnavailable(
      {
        timings: { prompt_per_second: 0 },
        usage: { prompt_tokens: 900.5, gufo: { prefill_ms: 1000 } },
      },
      undefined,
      "engine reported timings.prompt_per_second 0; a prefill rate must be a positive number",
    );
  });

  test("G5 an integer prompt token count still derives a prefill rate", () => {
    expectPrefill({ usage: { prompt_tokens: 900, gufo: { prefill_ms: 1000 } } }, undefined, {
      value: 900,
      status: "ok",
    });
  });

  test("G6 zero fallback prompt tokens keep the both-positive reason", () => {
    expectPrefillUnavailable(
      {},
      { promptTokens: 0, ttftMs: 500 },
      fallbackPrefillReason("500", "0"),
    );
  });
});

describe("#521 runPerfSuite records integer completion token count reasons", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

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

  test("R1 the stored decode_tps reason names a fractional completion token count", async () => {
    const runId = "run-perf-derived-decode-token-count";
    const client: PerfEngineClient = {
      listModels: () => Promise.resolve({ object: "list", data: [] }),
      tokenize: (content) =>
        Promise.resolve(Array.from(content).map((piece, id) => ({ id, piece }))),
      streamCompletion: ({ prompt }) =>
        Promise.resolve({
          ttftMs: 100,
          completionTokens: 1,
          promptTokens: prompt.length,
          final: { timings: { prompt_per_second: 1000 } },
        }),
      streamChat: () =>
        Promise.resolve({
          ttftMs: 10,
          completionTokens: 16,
          promptTokens: 8,
          final: { usage: { completion_tokens: 2.5, gufo: { decode_ms: 2000 } } },
        }),
    };

    const rows = await runSuite(runId, client);
    expect(metricOf(rows, "decode_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: decodeIntegerReason(2.5),
    });
  });
});
