import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { createHttpPerfEngineClient, type PerfEngineClient } from "../../src/perf/client.js";
import { runPerfSuite } from "../../src/perf/runner.js";
import { createManualClock } from "./fake-engine.js";

const RUN_ID = "run-perf-empty-stream";

const PROVENANCE: EvalProvenance = {
  engine: "llamacpp",
  engine_version: "b1-mtp",
  engine_commit: "0123abcd",
  binary_sha256: "ab".repeat(32),
  gguf_sha256: "cd".repeat(32),
  hf_revision: "main@deadbeef",
  quant: "Q4_K_M",
  ctx: 40960,
  flags: ["-np", "2", "-c", "40960"],
  host: "test-host",
};

const GOOD_BODY =
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
  'data: {"usage":{"prompt_tokens":4,"completion_tokens":4},"timings":{"predicted_per_second":40}}\n\n' +
  "data: [DONE]\n\n";

const EMPTY_BODY =
  'data: {"usage":{"prompt_tokens":4,"completion_tokens":0}}\n\n' + "data: [DONE]\n\n";

const THREE_DELTAS =
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n';

// Three content deltas and no usage frame at all.
const NO_USAGE_BODY = THREE_DELTAS + "data: [DONE]\n\n";

// 1e999 parses to Infinity, so the usage count is not finite.
const NON_FINITE_USAGE_BODY =
  THREE_DELTAS +
  'data: {"usage":{"prompt_tokens":4,"completion_tokens":1e999}}\n\n' +
  "data: [DONE]\n\n";

interface ScenarioOptions {
  /** Body for each chat call; null answers with a body-less response. */
  bodyForCall: (chatCall: number) => string | null;
  /** Clock advance in ms during each chat call (default 100). */
  advanceForCall?: (chatCall: number) => number;
  /** Replaces the client's completion-token count for a chat call. */
  completionTokensForCall?: (chatCall: number) => number | undefined;
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function metricOf(rows: PerfRunRow[], name: string): MetricValue {
  const row = rows.find((r) => r.metric_name === name);
  if (row === undefined) throw new Error(`missing perf metric ${name}`);
  return row.metric;
}

function pathnameOf(input: string | URL | Request): string {
  if (typeof input === "string") return new URL(input).pathname;
  if (input instanceof URL) return input.pathname;
  return new URL(input.url).pathname;
}

describe("runPerfSuite concurrency empty streams", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  async function runScenario(slots: 2 | 4, options: ScenarioOptions): Promise<PerfRunRow[]> {
    const clock = createManualClock(0);
    let chatCalls = 0;
    const fetchImpl: FetchLike = async (input): Promise<Response> => {
      if (pathnameOf(input) !== "/v1/chat/completions") {
        return new Response("nf", { status: 404 });
      }
      chatCalls += 1;
      const chatCall = chatCalls;
      await Promise.resolve();
      clock.advance(options.advanceForCall?.(chatCall) ?? 100);
      return new Response(options.bodyForCall(chatCall), {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const httpClient = createHttpPerfEngineClient("http://127.0.0.1:9", {
      clock,
      fetchImpl: fetchImpl as typeof fetch,
    });
    let streamCalls = 0;
    const client: PerfEngineClient = {
      ...httpClient,
      streamChat: async (input) => {
        streamCalls += 1;
        const streamCall = streamCalls;
        const result = await httpClient.streamChat(input);
        const override = options.completionTokensForCall?.(streamCall);
        return override === undefined ? result : { ...result, completionTokens: override };
      },
    };

    await runPerfSuite(db, {
      run_id: RUN_ID,
      model_name: "fake-model",
      provenance: PROVENANCE,
      client,
      clock,
      slots,
      prefillReason: "prefill is outside the empty-stream slice",
      decodeTokens: 4,
      concurrencyPromptWords: 4,
      started_at: "2026-11-28T00:00:00.000Z",
      host_machine: "test-host",
    });

    return listPerfRuns(db, { run_id: RUN_ID });
  }

  test("R1 one empty stream in a c2 burst makes the whole level unavailable", async () => {
    const rows = await runScenario(2, {
      bodyForCall: (chatCall) => (chatCall === 4 ? EMPTY_BODY : GOOD_BODY),
    });

    expect(metricOf(rows, "c2_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "1 of 2 concurrent streams produced no completion tokens",
    });
    expect(metricOf(rows, "c1_tps")).toEqual({ value: 40, status: "ok" });
    expect(metricOf(rows, "decode_tps")).toEqual({ value: 40, status: "ok" });
  });

  test("R2 two empty streams in a c4 burst make the whole level unavailable", async () => {
    const rows = await runScenario(4, {
      bodyForCall: (chatCall) => (chatCall === 6 || chatCall === 8 ? EMPTY_BODY : GOOD_BODY),
    });

    expect(metricOf(rows, "c4_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "2 of 4 concurrent streams produced no completion tokens",
    });
    expect(metricOf(rows, "c2_tps")).toEqual({ value: 40, status: "ok" });
  });

  test("R3 an empty c1 stream reports the empty-stream count", async () => {
    const rows = await runScenario(2, {
      bodyForCall: (chatCall) => (chatCall === 2 ? EMPTY_BODY : GOOD_BODY),
    });

    expect(metricOf(rows, "c1_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "1 of 1 concurrent streams produced no completion tokens",
    });
  });

  test("G1 all good streams keep every concurrency level ok", async () => {
    const rows = await runScenario(4, { bodyForCall: () => GOOD_BODY });

    expect(metricOf(rows, "c1_tps")).toEqual({ value: 40, status: "ok" });
    expect(metricOf(rows, "c2_tps")).toEqual({ value: 40, status: "ok" });
    expect(metricOf(rows, "c4_tps")).toEqual({ value: 40, status: "ok" });
  });
  // Chat call 1 is the decode stream; call 2 is the c1 burst.
  test("R4 a body-less c1 response counts 0 tokens and makes the level unavailable", async () => {
    const rows = await runScenario(2, {
      bodyForCall: (chatCall) => (chatCall === 2 ? null : GOOD_BODY),
    });

    expect(metricOf(rows, "c1_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "1 of 1 concurrent streams produced no completion tokens",
    });
    expect(metricOf(rows, "c2_tps")).toEqual({ value: 40, status: "ok" });
  });

  test("R5 a non-finite completion-token count makes the level unavailable", async () => {
    const rows = await runScenario(2, {
      bodyForCall: () => GOOD_BODY,
      completionTokensForCall: (streamCall) =>
        streamCall === 2 ? Number.POSITIVE_INFINITY : undefined,
    });

    expect(metricOf(rows, "c1_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "1 of 1 concurrent streams produced no completion tokens",
    });
  });

  test("F1 a stream with no usage counts its content deltas", async () => {
    const rows = await runScenario(2, {
      bodyForCall: (chatCall) => (chatCall === 2 ? NO_USAGE_BODY : GOOD_BODY),
    });

    // 3 deltas over 0.1 s.
    expect(metricOf(rows, "c1_tps")).toEqual({ value: 30, status: "ok" });
  });

  test("F2 a non-finite usage count falls back to the content deltas", async () => {
    const rows = await runScenario(2, {
      bodyForCall: (chatCall) => (chatCall === 2 ? NON_FINITE_USAGE_BODY : GOOD_BODY),
    });

    expect(metricOf(rows, "c1_tps")).toEqual({ value: 30, status: "ok" });
  });

  test("T1 a frozen clock (zero elapsed) records no measurable throughput", async () => {
    const rows = await runScenario(2, {
      bodyForCall: () => GOOD_BODY,
      advanceForCall: (chatCall) => (chatCall === 2 ? 0 : 100),
    });

    expect(metricOf(rows, "c1_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "no measurable throughput",
    });
    expect(metricOf(rows, "c2_tps")).toEqual({ value: 40, status: "ok" });
  });

  test("T2 a clock that runs backwards (negative throughput) records no measurable throughput", async () => {
    const rows = await runScenario(2, {
      bodyForCall: () => GOOD_BODY,
      advanceForCall: (chatCall) => (chatCall === 2 ? -100 : 100),
    });

    expect(metricOf(rows, "c1_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "no measurable throughput",
    });
  });
});
