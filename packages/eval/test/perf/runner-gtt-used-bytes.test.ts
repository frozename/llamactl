// RED pins for #521: an ok GTT observation still has to carry a
// non-negative safe integer byte count before it can join the peak fold.

import type { GttObservation } from "@llamactl/core/resources/memory";

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { FakeEngine, FakeEngineOptions, ManualClock } from "./fake-engine.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { createHttpPerfEngineClient } from "../../src/perf/client.js";
import { runPerfSuite } from "../../src/perf/runner.js";
import { createManualClock, startFakeEngine } from "./fake-engine.js";

const RUN_ID = "run-perf-gtt-used-bytes";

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

function engineOpts(clock: ManualClock): FakeEngineOptions {
  return {
    clock,
    ctx: 40960,
    acceptance: "llamacpp",
    ttftMs: 250,
    tokenMs: 20,
    promptTps: 900,
    decodeTps: 50,
  };
}

function metricOf(rows: PerfRunRow[], name: string): MetricValue {
  const row = rows.find((r) => r.metric_name === name);
  if (row === undefined) throw new Error(`missing perf metric ${name}`);
  return row.metric;
}

function unavailableMetric(reason: string): MetricValue {
  return { value: null, status: "unavailable", reason };
}

function gttObservation(usedBytes: number): GttObservation {
  return {
    status: "ok",
    totalBytes: 16 * 2 ** 30,
    usedBytes,
    observedAtMs: 0,
    source: "fixture",
    scope: "shared",
  };
}

function gttInvalidReason(value: number): string {
  return `GTT reader returned no sample (status: ok, usedBytes: ${String(value)})`;
}

describe("runPerfSuite GTT usedBytes", () => {
  let db: Database;
  const engines: FakeEngine[] = [];

  function startEngine(opts: FakeEngineOptions): FakeEngine {
    const engine = startFakeEngine(opts);
    engines.push(engine);
    return engine;
  }

  async function runScenario(
    usedBytesForCall: (call: number) => number,
  ): Promise<{ rows: PerfRunRow[]; gttCalls: number }> {
    let gttCalls = 0;
    const clock = createManualClock();
    const fake = startEngine(engineOpts(clock));
    const client = createHttpPerfEngineClient(fake.url, { clock });

    await runPerfSuite(db, {
      run_id: RUN_ID,
      model_name: "fake-model",
      provenance: PROVENANCE,
      client,
      clock,
      readers: {
        gtt: () => {
          gttCalls += 1;
          return gttObservation(usedBytesForCall(gttCalls));
        },
      },
      prefillReason: "prefill is outside the GTT usedBytes slice",
      decodeTokens: 1,
      concurrencyPromptWords: 4,
    });

    return { rows: listPerfRuns(db, { run_id: RUN_ID }), gttCalls };
  }

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    for (const engine of engines.splice(0)) engine.stop();
    db.close();
  });

  test("G1 a fractional GTT usedBytes is not recorded", async () => {
    const value = 1.5;
    const { rows, gttCalls } = await runScenario(() => value);

    expect(gttCalls).toBe(10);
    expect(metricOf(rows, "peak_gtt_bytes")).toEqual(unavailableMetric(gttInvalidReason(value)));
  });

  test("G2 an unsafe integer GTT usedBytes is not recorded", async () => {
    const value = Number.MAX_SAFE_INTEGER + 1;
    const { rows, gttCalls } = await runScenario(() => value);

    expect(gttCalls).toBe(10);
    expect(metricOf(rows, "peak_gtt_bytes")).toEqual(unavailableMetric(gttInvalidReason(value)));
  });

  test("G3 invalid later samples do not raise a valid GTT peak", async () => {
    const { rows, gttCalls } = await runScenario((call) => (call === 1 ? 1024 : 4096.5));

    expect(gttCalls).toBe(10);
    expect(metricOf(rows, "peak_gtt_bytes")).toEqual({ value: 1024, status: "ok" });
  });

  test("G4 guard: a zero GTT usedBytes is a measured zero", async () => {
    const { rows, gttCalls } = await runScenario(() => 0);

    expect(gttCalls).toBe(10);
    expect(metricOf(rows, "peak_gtt_bytes")).toEqual({ value: 0, status: "ok" });
  });

  test("G5 guard: the maximum safe integer GTT usedBytes records ok", async () => {
    const { rows, gttCalls } = await runScenario(() => Number.MAX_SAFE_INTEGER);

    expect(gttCalls).toBe(10);
    expect(metricOf(rows, "peak_gtt_bytes")).toEqual({
      value: Number.MAX_SAFE_INTEGER,
      status: "ok",
    });
  });

  test("G6 guard: a negative GTT usedBytes stays unavailable", async () => {
    const value = -1;
    const { rows, gttCalls } = await runScenario(() => value);

    expect(gttCalls).toBe(10);
    expect(metricOf(rows, "peak_gtt_bytes")).toEqual(unavailableMetric(gttInvalidReason(value)));
  });
});
