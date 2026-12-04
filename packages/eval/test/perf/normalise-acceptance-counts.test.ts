import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfEngineClient } from "../../src/perf/client.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { normaliseAcceptance } from "../../src/perf/normalise.js";
import { runPerfSuite } from "../../src/perf/runner.js";

const RUN_ID = "run-acc-counts";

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

function metricOf(rows: PerfRunRow[], name: string): MetricValue {
  const row = rows.find((r) => r.metric_name === name);
  if (row === undefined) throw new Error(`missing perf metric ${name}`);
  return row.metric;
}

describe("#521 spec_acceptance names partial and malformed draft counts", () => {
  test("C1: timings drafted tokens without an accepted count are named", () => {
    expect(normaliseAcceptance({ timings: { draft_n: 12 } })).toEqual({
      value: null,
      status: "unavailable",
      reason: "engine reported 12 drafted tokens but no accepted draft token count",
    });
  });

  test("C2: negative timings drafted tokens are malformed", () => {
    expect(normaliseAcceptance({ timings: { draft_n: -4, draft_n_accepted: 2 } })).toEqual({
      value: null,
      status: "unavailable",
      reason:
        "engine reported -4 drafted tokens; a drafted token count must be a non-negative integer",
    });
  });

  test("C3: fractional timings drafted tokens are malformed", () => {
    expect(normaliseAcceptance({ timings: { draft_n: 10.5, draft_n_accepted: 7 } })).toEqual({
      value: null,
      status: "unavailable",
      reason:
        "engine reported 10.5 drafted tokens; a drafted token count must be a non-negative integer",
    });
  });

  test("C4: negative timings accepted draft tokens are malformed", () => {
    expect(normaliseAcceptance({ timings: { draft_n: 10, draft_n_accepted: -1 } })).toEqual({
      value: null,
      status: "unavailable",
      reason:
        "engine reported -1 accepted draft tokens of 10 drafted; an accepted draft token count must be a non-negative integer",
    });
  });

  test("C5: fractional timings accepted draft tokens are malformed", () => {
    expect(normaliseAcceptance({ timings: { draft_n: 10, draft_n_accepted: 7.5 } })).toEqual({
      value: null,
      status: "unavailable",
      reason:
        "engine reported 7.5 accepted draft tokens of 10 drafted; an accepted draft token count must be a non-negative integer",
    });
  });

  test("C6: gufo drafted tokens without an accepted count are named", () => {
    expect(normaliseAcceptance({ usage: { gufo: { draft_tokens: 20 } } })).toEqual({
      value: null,
      status: "unavailable",
      reason: "engine reported 20 drafted tokens but no accepted draft token count",
    });
  });

  test("C7: the first malformed source wins over a later partial source", () => {
    expect(
      normaliseAcceptance({
        timings: { draft_n: -1, draft_n_accepted: 0 },
        usage: { kapitsa: { draft_tokens: 8 } },
      }),
    ).toEqual({
      value: null,
      status: "unavailable",
      reason:
        "engine reported -1 drafted tokens; a drafted token count must be a non-negative integer",
    });
  });

  test("G1: a partial source falls through to a later valid source", () => {
    expect(
      normaliseAcceptance({
        timings: { draft_n: 12 },
        usage: { draft_tokens: 10, draft_tokens_accepted: 5 },
      }),
    ).toEqual({ value: 0.5, status: "ok" });
  });

  test("G2: usage without draft fields reports no draft acceptance", () => {
    expect(normaliseAcceptance({ usage: { prompt_tokens: 5, completion_tokens: 5 } })).toEqual({
      value: null,
      status: "unavailable",
      reason: "engine reports no draft acceptance",
    });
  });

  test("G3: a non-numeric drafted token count is not a draft source", () => {
    expect(normaliseAcceptance({ timings: { draft_n: "12", draft_n_accepted: 6 } })).toEqual({
      value: null,
      status: "unavailable",
      reason: "engine reports no draft acceptance",
    });
  });

  test("G4: zero drafted tokens reports no draft tokens proposed", () => {
    expect(normaliseAcceptance({ timings: { draft_n: 0 } })).toEqual({
      value: null,
      status: "unavailable",
      reason: "no draft tokens proposed",
    });
  });

  test("G5: a later zero-drafted source wins over an earlier partial source", () => {
    expect(
      normaliseAcceptance({
        timings: { draft_n: 12 },
        usage: { draft_tokens: 0 },
      }),
    ).toEqual({
      value: null,
      status: "unavailable",
      reason: "no draft tokens proposed",
    });
  });

  test("G6: a later impossible ratio wins over an earlier partial source", () => {
    expect(
      normaliseAcceptance({
        timings: { draft_n: 12 },
        usage: { draft_tokens: 10, draft_tokens_accepted: 11 },
      }),
    ).toEqual({
      value: null,
      status: "unavailable",
      reason: "engine reported 11 accepted draft tokens of 10 drafted; acceptance cannot exceed 1",
    });
  });

  test("R1: runPerfSuite stores a partial draft count as unavailable without harming decode", async () => {
    const forbiddenCalls: string[] = [];
    const client: PerfEngineClient = {
      listModels: () => {
        forbiddenCalls.push("listModels");
        throw new Error("listModels must not be called");
      },
      tokenize: () => {
        forbiddenCalls.push("tokenize");
        throw new Error("tokenize must not be called");
      },
      streamCompletion: () => {
        forbiddenCalls.push("streamCompletion");
        throw new Error("streamCompletion must not be called");
      },
      streamChat: () =>
        Promise.resolve({
          ttftMs: 10,
          completionTokens: 16,
          promptTokens: 8,
          final: {
            timings: { predicted_per_second: 50, draft_n: 9 },
          },
        }),
    };
    const db = new Database(":memory:");

    try {
      await runPerfSuite(db, {
        run_id: RUN_ID,
        model_name: "fake",
        provenance: PROVENANCE,
        clock: { now: () => 0 },
        client,
        prefillReason: "prefill skipped in this test",
        slots: null,
        decodeTokens: 16,
        concurrencyPromptWords: 8,
        started_at: "2026-11-27T00:00:00.000Z",
        host_machine: "test-host",
      });

      expect(forbiddenCalls).toEqual([]);
      const rows = listPerfRuns(db, { run_id: RUN_ID });
      expect(metricOf(rows, "spec_acceptance")).toEqual({
        value: null,
        status: "unavailable",
        reason: "engine reported 9 drafted tokens but no accepted draft token count",
      });
      expect(metricOf(rows, "decode_tps")).toEqual({ value: 50, status: "ok" });
    } finally {
      db.close();
    }
  });
});
