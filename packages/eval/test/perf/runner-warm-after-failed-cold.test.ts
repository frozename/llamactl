import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfSuiteLoadHooks } from "../../src/perf/runner.js";
import type { FakeEngine, FakeEngineOptions, ManualClock } from "./fake-engine.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { createHttpPerfEngineClient } from "../../src/perf/client.js";
import { runPerfSuite } from "../../src/perf/runner.js";
import { createManualClock, startFakeEngine } from "./fake-engine.js";

const RUN_ID = "run-perf-warm-after-failed-cold";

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

describe("runPerfSuite warm load after a failed cold load", () => {
  let db: Database;
  const engines: FakeEngine[] = [];

  function startEngine(opts: FakeEngineOptions): FakeEngine {
    const engine = startFakeEngine(opts);
    engines.push(engine);
    return engine;
  }

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    for (const engine of engines.splice(0)) engine.stop();
    db.close();
  });

  async function runScenario(
    makeLoad: (clock: ManualClock) => PerfSuiteLoadHooks,
  ): Promise<PerfRunRow[]> {
    const clock = createManualClock(0);
    const fake = startEngine(engineOpts(clock));
    const client = createHttpPerfEngineClient(fake.url, { clock });

    await runPerfSuite(db, {
      run_id: RUN_ID,
      model_name: "fake-model",
      provenance: PROVENANCE,
      client,
      clock,
      slots: 2,
      load: makeLoad(clock),
      prefillReason: "prefill is outside the warm-load slice",
      decodeTokens: 4,
      concurrencyPromptWords: 4,
      started_at: "2026-12-02T00:00:00.000Z",
      host_machine: "test-host",
    });

    return listPerfRuns(db, { run_id: RUN_ID });
  }

  test("#521 cold failure still runs warm without measuring it as warm (kills: treating a relaunch after a failed cold boot as a warm load)", async () => {
    const order: string[] = [];
    const rows = await runScenario((clock) => ({
      cold: (): void => {
        throw new Error("cold boot exploded");
      },
      beforeWarm: (): void => {
        order.push("beforeWarm");
      },
      warm: (): void => {
        order.push("warm");
        clock.advance(1500);
      },
    }));

    expect(order).toEqual(["beforeWarm", "warm"]);
    expect(metricOf(rows, "load_cold_ms")).toEqual({
      value: null,
      status: "unavailable",
      reason: "load_cold_ms failed: cold boot exploded",
    });
    expect(metricOf(rows, "load_warm_ms")).toEqual({
      value: null,
      status: "unavailable",
      reason: "load_warm_ms is not a warm load: the cold load before it failed: cold boot exploded",
    });
    expect(metricOf(rows, "decode_tps").status).toBe("ok");
  });

  test("#521 warm failure wins over cold failure (kills: replacing the warm hook failure with cold contamination)", async () => {
    const rows = await runScenario(() => ({
      cold: (): void => {
        throw new Error("cold boot exploded");
      },
      warm: (): void => {
        throw new Error("relaunch refused");
      },
    }));

    expect(metricOf(rows, "load_warm_ms")).toEqual({
      value: null,
      status: "unavailable",
      reason: "load_warm_ms failed: relaunch refused",
    });
  });

  test("#521 beforeWarm failure skips warm after cold failure (kills: running the warm hook after teardown failed)", async () => {
    let warmCalls = 0;
    const rows = await runScenario(() => ({
      cold: (): void => {
        throw new Error("cold boot exploded");
      },
      beforeWarm: (): void => {
        throw new Error("teardown exploded");
      },
      warm: (): void => {
        warmCalls += 1;
      },
    }));

    expect(warmCalls).toBe(0);
    expect(metricOf(rows, "load_warm_ms")).toEqual({
      value: null,
      status: "unavailable",
      reason: "load_warm_ms failed: teardown exploded",
    });
  });

  test("#521 successful cold and warm loads keep their timings (kills: treating every warm load as cold-contaminated)", async () => {
    const rows = await runScenario((clock) => ({
      cold: (): void => {
        clock.advance(9000);
      },
      warm: (): void => {
        clock.advance(1500);
      },
    }));

    expect(metricOf(rows, "load_cold_ms")).toEqual({ value: 9000, status: "ok" });
    expect(metricOf(rows, "load_warm_ms")).toEqual({ value: 1500, status: "ok" });
  });

  test("#521 missing cold hook does not contaminate warm load (kills: treating an absent cold hook as a failed cold load)", async () => {
    const rows = await runScenario((clock) => ({
      warm: (): void => {
        clock.advance(1500);
      },
    }));

    expect(metricOf(rows, "load_warm_ms")).toEqual({ value: 1500, status: "ok" });
  });
});
