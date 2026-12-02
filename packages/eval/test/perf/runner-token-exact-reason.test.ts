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
  ctx: 40960,
  flags: [],
  host: "test-host",
};

const PREFILL_STEPS = [
  { tokens: 4096, fillerWords: 4112, metricName: "prefill_4k_tps" },
  { tokens: 16384, fillerWords: 16400, metricName: "prefill_16k_tps" },
  { tokens: 32768, fillerWords: 32784, metricName: "prefill_32k_tps" },
  { tokens: 65536, fillerWords: 65552, metricName: "prefill_64k_tps" },
] as const;

interface StubbedRun {
  rows: PerfRunRow[];
  streamCompletionCalls: number;
}

function metricOf(rows: PerfRunRow[], name: string): MetricValue {
  const row = rows.find((r) => r.metric_name === name);
  if (row === undefined) throw new Error(`missing perf metric ${name}`);
  return row.metric;
}

function createStubClient(tokenize: PerfEngineClient["tokenize"]): {
  client: PerfEngineClient;
  counts: { streamCompletionCalls: number };
} {
  const counts = { streamCompletionCalls: 0 };
  const client: PerfEngineClient = {
    listModels: () => Promise.resolve({ data: [] }),
    tokenize,
    streamCompletion: () => {
      counts.streamCompletionCalls += 1;
      return Promise.resolve({
        ttftMs: 100,
        completionTokens: 1,
        promptTokens: null,
        final: { timings: { prompt_per_second: 1000 } },
      });
    },
    streamChat: () =>
      Promise.resolve({
        ttftMs: 10,
        completionTokens: 16,
        promptTokens: 8,
        final: {},
      }),
  };
  return { client, counts };
}

function wordPieces(content: string): { id: number; piece: string }[] {
  return content
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word, id) => ({ id, piece: `${word} ` }));
}

describe("#521 perf token-exact prompt refusal reasons", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  async function runWithTokenize(
    runId: string,
    tokenize: PerfEngineClient["tokenize"],
  ): Promise<StubbedRun> {
    const { client, counts } = createStubClient(tokenize);
    await runPerfSuite(db, {
      run_id: runId,
      model_name: "target-model",
      provenance: PROVENANCE,
      client,
      clock: { now: () => 0 },
      slots: null,
      ctx: 200000,
      decodeTokens: 16,
      concurrencyPromptWords: 8,
      loadReason: "load not measured in this test",
      started_at: "2026-11-28T00:00:00.000Z",
      host_machine: "test-host",
    });
    return { rows: listPerfRuns(db, { run_id: runId }), ...counts };
  }

  test("R1: a short tokenizer records the filler and target counts and skips completion", async () => {
    const result = await runWithTokenize("run-token-exact-short", () =>
      Promise.resolve(Array.from({ length: 10 }, (_, id) => ({ id, piece: "x " }))),
    );

    for (const step of PREFILL_STEPS) {
      expect(metricOf(result.rows, step.metricName), step.metricName).toEqual({
        value: null,
        status: "unavailable",
        reason: `could not build a token-exact prompt: the tokenizer split a ${String(
          step.fillerWords,
        )}-word filler into 10 tokens, fewer than the ${String(step.tokens)}-token target`,
      });
    }
    expect(result.streamCompletionCalls).toBe(0);
  });

  test("R2: a round-trip mismatch records the re-tokenized count and skips completion", async () => {
    const result = await runWithTokenize("run-token-exact-round-trip", (content) =>
      Promise.resolve([...wordPieces(content), { id: 0, piece: "" }]),
    );

    for (const step of PREFILL_STEPS) {
      expect(metricOf(result.rows, step.metricName), step.metricName).toEqual({
        value: null,
        status: "unavailable",
        reason: `could not build a token-exact prompt: the first ${String(
          step.tokens,
        )} token pieces re-tokenize to ${String(step.tokens + 1)} tokens`,
      });
    }
    expect(result.streamCompletionCalls).toBe(0);
  });

  // Kills: `first.length < tokens` -> `<=` (an exact-length filler split is
  // usable and must not be refused).
  test("G2: a filler that tokenizes to exactly the target count runs prefill", async () => {
    const result = await runWithTokenize("run-token-exact-boundary", (content) => {
      const pieces = wordPieces(content);
      const step = PREFILL_STEPS.find((s) => s.fillerWords === pieces.length);
      return Promise.resolve(step === undefined ? pieces : pieces.slice(0, step.tokens));
    });

    for (const step of PREFILL_STEPS) {
      expect(metricOf(result.rows, step.metricName), step.metricName).toEqual({
        value: 1000,
        status: "ok",
      });
    }
    expect(result.streamCompletionCalls).toBeGreaterThan(0);
  });

  // Kills: `second.length !== tokens` -> `>` (a re-tokenize that comes back
  // short is a mismatch too).
  test("R3: a round trip that re-tokenizes short records the re-tokenized count", async () => {
    const result = await runWithTokenize("run-token-exact-round-trip-short", (content) => {
      const pieces = wordPieces(content);
      const isFiller = PREFILL_STEPS.some((s) => s.fillerWords === pieces.length);
      return Promise.resolve(isFiller ? pieces : pieces.slice(0, -1));
    });

    for (const step of PREFILL_STEPS) {
      expect(metricOf(result.rows, step.metricName), step.metricName).toEqual({
        value: null,
        status: "unavailable",
        reason: `could not build a token-exact prompt: the first ${String(
          step.tokens,
        )} token pieces re-tokenize to ${String(step.tokens - 1)} tokens`,
      });
    }
    expect(result.streamCompletionCalls).toBe(0);
  });

  test("G1: an exact word-piece round trip runs prefill", async () => {
    const result = await runWithTokenize("run-token-exact-green", (content) =>
      Promise.resolve(wordPieces(content)),
    );

    expect(metricOf(result.rows, "prefill_4k_tps")).toEqual({ value: 1000, status: "ok" });
    expect(result.streamCompletionCalls).toBeGreaterThan(0);
  });
});
