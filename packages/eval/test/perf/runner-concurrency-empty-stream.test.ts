import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { createHttpPerfEngineClient } from "../../src/perf/client.js";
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

  async function runScenario(
    slots: 2 | 4,
    bodyForCall: (chatCall: number) => string,
  ): Promise<PerfRunRow[]> {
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
      return new Response(bodyForCall(chatCall), {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const client = createHttpPerfEngineClient("http://127.0.0.1:9", {
      clock,
      fetchImpl: fetchImpl as typeof fetch,
    });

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
    const rows = await runScenario(2, (chatCall) => (chatCall === 4 ? EMPTY_BODY : GOOD_BODY));

    expect(metricOf(rows, "c2_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "1 of 2 concurrent streams produced no completion tokens",
    });
    expect(metricOf(rows, "c1_tps")).toEqual({ value: 40, status: "ok" });
    expect(metricOf(rows, "decode_tps")).toEqual({ value: 40, status: "ok" });
  });

  test("R2 two empty streams in a c4 burst make the whole level unavailable", async () => {
    const rows = await runScenario(4, (chatCall) =>
      chatCall === 6 || chatCall === 8 ? EMPTY_BODY : GOOD_BODY,
    );

    expect(metricOf(rows, "c4_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "2 of 4 concurrent streams produced no completion tokens",
    });
    expect(metricOf(rows, "c2_tps")).toEqual({ value: 40, status: "ok" });
  });

  test("R3 an empty c1 stream reports the empty-stream count", async () => {
    const rows = await runScenario(2, (chatCall) => (chatCall === 2 ? EMPTY_BODY : GOOD_BODY));

    expect(metricOf(rows, "c1_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "1 of 1 concurrent streams produced no completion tokens",
    });
  });

  test("G1 all good streams keep every concurrency level ok", async () => {
    const rows = await runScenario(4, () => GOOD_BODY);

    expect(metricOf(rows, "c1_tps")).toEqual({ value: 40, status: "ok" });
    expect(metricOf(rows, "c2_tps")).toEqual({ value: 40, status: "ok" });
    expect(metricOf(rows, "c4_tps")).toEqual({ value: 40, status: "ok" });
  });
});
