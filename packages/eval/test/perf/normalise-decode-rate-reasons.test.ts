import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfEngineClient } from "../../src/perf/client.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { normaliseDecodeTps } from "../../src/perf/normalise.js";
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

function decodeReason(field: string, shown: string): string {
  return `engine reported ${field} ${shown}; a decode rate must be a positive number`;
}

function derivedDecodeReason(shownMs: string, shownTokens: string): string {
  return `engine reported usage.gufo.decode_ms ${shownMs} and usage.completion_tokens ${shownTokens}; deriving a decode rate needs both to be positive numbers`;
}

function expectDecode(payload: unknown, expected: MetricValue): void {
  expect(normaliseDecodeTps(payload)).toEqual(expected);
}

function expectDecodeUnavailable(payload: unknown, reason: string): void {
  expectDecode(payload, { value: null, status: "unavailable", reason });
}

function metricOf(rows: PerfRunRow[], name: string): MetricValue {
  const row = rows.find((r) => r.metric_name === name);
  if (row === undefined) throw new Error(`missing perf metric ${name}`);
  return row.metric;
}

describe("#521 normaliseDecodeTps decode-rate reasons", () => {
  test("R1 zero timings.predicted_per_second names the invalid engine rate", () => {
    expectDecodeUnavailable(
      { timings: { predicted_per_second: 0 } },
      decodeReason("timings.predicted_per_second", "0"),
    );
  });

  test("R2 negative timings.predicted_per_second names the invalid engine rate", () => {
    expectDecodeUnavailable(
      { timings: { predicted_per_second: -5 } },
      decodeReason("timings.predicted_per_second", "-5"),
    );
  });

  test("R3 string usage.completion_tokens_per_second keeps its JSON spelling", () => {
    expectDecodeUnavailable(
      { usage: { completion_tokens_per_second: "50" } },
      decodeReason("usage.completion_tokens_per_second", '"50"'),
    );
  });

  test("R4 zero usage.gufo.decode_ms blocks the derived decode rate", () => {
    expectDecodeUnavailable(
      { usage: { completion_tokens: 100, gufo: { decode_ms: 0 } } },
      derivedDecodeReason("0", "100"),
    );
  });

  test("R5 missing usage.completion_tokens blocks the derived decode rate", () => {
    expectDecodeUnavailable(
      { usage: { gufo: { decode_ms: 2000 } } },
      derivedDecodeReason("2000", "absent"),
    );
  });

  test("R6 the first invalid decode-rate source wins the recorded reason", () => {
    expectDecodeUnavailable(
      {
        timings: { predicted_per_second: 0 },
        usage: { completion_tokens_per_second: -1 },
      },
      decodeReason("timings.predicted_per_second", "0"),
    );
  });

  test("G1 a later valid decode-rate source still wins", () => {
    expectDecode(
      {
        timings: { predicted_per_second: 0 },
        usage: { completion_tokens_per_second: 42 },
      },
      { value: 42, status: "ok" },
    );
  });

  test("G2 an empty payload keeps the generic no-rate reason", () => {
    expectDecodeUnavailable({}, "engine reports no decode rate");
  });

  test("G3 plain OpenAI completion_tokens alone is not a rate source", () => {
    expectDecodeUnavailable({ usage: { completion_tokens: 16 } }, "engine reports no decode rate");
  });

  test("G4 positive gufo decode milliseconds and completion tokens derive a rate", () => {
    expectDecode(
      { usage: { completion_tokens: 100, gufo: { decode_ms: 2000 } } },
      { value: 50, status: "ok" },
    );
  });

  test("G5 null gufo decode milliseconds counts as absent", () => {
    expectDecodeUnavailable(
      { usage: { completion_tokens: 100, gufo: { decode_ms: null } } },
      "engine reports no decode rate",
    );
  });

  test("G6 null timings.predicted_per_second counts as absent", () => {
    expectDecodeUnavailable(
      { timings: { predicted_per_second: null } },
      "engine reports no decode rate",
    );
  });

  test("G7 null usage.completion_tokens_per_second counts as absent", () => {
    expectDecodeUnavailable(
      { usage: { completion_tokens_per_second: null } },
      "engine reports no decode rate",
    );
  });
});

describe("#521 runPerfSuite records decode-rate reasons", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  test("R7 the stored decode_tps reason names the invalid timings rate", async () => {
    const runId = "run-perf-decode-rate-reason";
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
          final: {
            timings: { predicted_per_second: 0 },
            usage: { completion_tokens: 16 },
          },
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

    const rows = listPerfRuns(db, { run_id: runId });
    expect(metricOf(rows, "decode_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: decodeReason("timings.predicted_per_second", "0"),
    });
    expect(metricOf(rows, "ttft_ms")).toEqual({ value: 10, status: "ok" });
  });
});
