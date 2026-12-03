import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { createHttpPerfEngineClient } from "../../src/perf/client.js";
import { runPerfSuite } from "../../src/perf/runner.js";
import { createManualClock } from "./fake-engine.js";

const RUN_ID = "run-perf-stream-error";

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

describe("runPerfSuite stream errors", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  async function runScenario(bodyForCall: (chatCall: number) => string): Promise<PerfRunRow[]> {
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
      slots: 2,
      prefillReason: "prefill is outside the stream-error slice",
      decodeTokens: 4,
      concurrencyPromptWords: 4,
      started_at: "2026-11-28T00:00:00.000Z",
      host_machine: "test-host",
    });

    return listPerfRuns(db, { run_id: RUN_ID });
  }

  test("R1 a decode stream error fails decode_tps, ttft_ms and spec_acceptance together", async () => {
    const rows = await runScenario((chatCall) =>
      chatCall === 1
        ? 'data: {"error":{"code":500,"message":"kv cache full","type":"server_error"}}\n\ndata: [DONE]\n\n'
        : GOOD_BODY,
    );

    for (const name of ["decode_tps", "ttft_ms", "spec_acceptance"]) {
      expect(metricOf(rows, name)).toEqual({
        value: null,
        status: "unavailable",
        reason: `${name} failed: /v1/chat/completions stream error: kv cache full`,
      });
    }
    expect(metricOf(rows, "c1_tps")).toEqual({ value: 40, status: "ok" });
  });

  test("R2 one failed stream in a c2 burst makes only that level unavailable", async () => {
    const rows = await runScenario((chatCall) =>
      chatCall === 4
        ? 'data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: {"error":{"message":"slot 1 evicted"}}\n\ndata: [DONE]\n\n'
        : GOOD_BODY,
    );

    expect(metricOf(rows, "c2_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "c2_tps failed: /v1/chat/completions stream error: slot 1 evicted",
    });
    expect(metricOf(rows, "c1_tps")).toEqual({ value: 40, status: "ok" });
    expect(metricOf(rows, "decode_tps")).toEqual({ value: 40, status: "ok" });
    expect(metricOf(rows, "c4_tps")).toEqual({
      value: null,
      status: "unavailable",
      reason: "engine slots 2 < concurrency 4",
    });
  });
});
