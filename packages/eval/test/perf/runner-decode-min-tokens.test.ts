import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { createHttpPerfEngineClient, type PerfEngineClient } from "../../src/perf/client.js";
import { runPerfSuite } from "../../src/perf/runner.js";
import { createManualClock } from "./fake-engine.js";

const RUN_ID = "run-perf-decode-min-tokens";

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

const ONE_DELTA_BODY =
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
  'data: {"usage":{"prompt_tokens":4,"completion_tokens":1},"timings":{"predicted_per_second":250000}}\n\n' +
  "data: [DONE]\n\n";

const ZERO_DELTA_BODY =
  'data: {"usage":{"prompt_tokens":4,"completion_tokens":0},"timings":{"predicted_per_second":40}}\n\n' +
  "data: [DONE]\n\n";

const TWO_DELTAS_BODY =
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
  'data: {"usage":{"prompt_tokens":4,"completion_tokens":2},"timings":{"predicted_per_second":40}}\n\n' +
  "data: [DONE]\n\n";

const ONE_DELTA_DRAFT_BODY =
  'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
  'data: {"usage":{"prompt_tokens":4,"completion_tokens":1},"timings":{"predicted_per_second":250000,"draft_n":4,"draft_n_accepted":3}}\n\n' +
  "data: [DONE]\n\n";

interface ScenarioOptions {
  bodyForCall: (chatCall: number) => string;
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

function unavailableDecodeReason(tokens: number): string {
  return `decode_tps needs at least 2 completion tokens; the decode stream produced ${String(tokens)}`;
}

describe("runPerfSuite decode minimum completion tokens", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  async function runScenario(options: ScenarioOptions): Promise<PerfRunRow[]> {
    const clock = createManualClock(0);
    let chatCalls = 0;
    const fetchImpl: FetchLike = async (input): Promise<Response> => {
      if (pathnameOf(input) !== "/v1/chat/completions") {
        return new Response("nf", { status: 404 });
      }
      chatCalls += 1;
      const chatCall = chatCalls;
      await Promise.resolve();
      clock.advance(100);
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
      slots: 2,
      prefillReason: "prefill is outside the decode slice",
      decodeTokens: 4,
      concurrencyPromptWords: 4,
      started_at: "2026-11-28T00:00:00.000Z",
      host_machine: "test-host",
    });

    return listPerfRuns(db, { run_id: RUN_ID });
  }

  test("R1 one decode completion token makes decode_tps unavailable", async () => {
    const rows = await runScenario({
      bodyForCall: (chatCall) => (chatCall === 1 ? ONE_DELTA_BODY : GOOD_BODY),
    });

    expect(metricOf(rows, "decode_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: unavailableDecodeReason(1),
    });
  });

  test("R2 zero decode completion tokens makes decode_tps unavailable", async () => {
    const rows = await runScenario({
      bodyForCall: (chatCall) => (chatCall === 1 ? ZERO_DELTA_BODY : GOOD_BODY),
    });

    expect(metricOf(rows, "decode_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: unavailableDecodeReason(0),
    });
  });

  test("R3 a non-finite decode completion-token count makes decode_tps unavailable", async () => {
    const rows = await runScenario({
      bodyForCall: () => GOOD_BODY,
      completionTokensForCall: (streamCall) =>
        streamCall === 1 ? Number.POSITIVE_INFINITY : undefined,
    });

    expect(metricOf(rows, "decode_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: unavailableDecodeReason(Number.POSITIVE_INFINITY),
    });
  });

  test("G1 exactly two decode completion tokens is the boundary", async () => {
    const rows = await runScenario({
      bodyForCall: (chatCall) => (chatCall === 1 ? TWO_DELTAS_BODY : GOOD_BODY),
    });

    expect(metricOf(rows, "decode_tps")).toEqual({ value: 40, status: "ok" });
  });

  test("G2 only decode_tps is gated by the decode-token minimum", async () => {
    const rows = await runScenario({
      bodyForCall: (chatCall) => (chatCall === 1 ? ONE_DELTA_DRAFT_BODY : GOOD_BODY),
    });

    expect(metricOf(rows, "ttft_ms").status).toBe("ok");
    expect(metricOf(rows, "spec_acceptance")).toEqual({ value: 0.75, status: "ok" });
    expect(metricOf(rows, "c1_tps")).toEqual({ value: 40, status: "ok" });
  });
});
