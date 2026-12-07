// RED pins for #521: numeric reader samples outside the byte-count domain
// are invalid measurements, not missing samples or recordable values.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { IoByteCounts } from "../../src/perf/normalise.js";
import type { PerfSuiteReaders } from "../../src/perf/runner.js";
import type { FakeEngine, FakeEngineOptions, ManualClock } from "./fake-engine.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { createHttpPerfEngineClient } from "../../src/perf/client.js";
import { runPerfSuite } from "../../src/perf/runner.js";
import { createManualClock, startFakeEngine } from "./fake-engine.js";

const RUN_ID = "run-perf-invalid-reader-samples";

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

function peakRssInvalidReason(value: number): string {
  return `peak-RSS reader returned ${String(
    value,
  )}; a peak RSS must be a positive safe integer byte count`;
}

function ioInvalidReason(sample: IoByteCounts): string {
  return `I/O reader returned an invalid sample (read_bytes ${String(
    sample.readBytes,
  )}, write_bytes ${String(sample.writeBytes)}); I/O byte counts must be non-negative safe integers`;
}

function unavailableMetric(reason: string): MetricValue {
  return { value: null, status: "unavailable", reason };
}

type IoSampleSpec = IoByteCounts | null | (() => IoByteCounts | null);

describe("runPerfSuite invalid reader samples", () => {
  let db: Database;
  const engines: FakeEngine[] = [];

  function startEngine(opts: FakeEngineOptions): FakeEngine {
    const engine = startFakeEngine(opts);
    engines.push(engine);
    return engine;
  }

  async function runScenario(readers: PerfSuiteReaders): Promise<PerfRunRow[]> {
    const clock = createManualClock();
    const fake = startEngine(engineOpts(clock));
    const client = createHttpPerfEngineClient(fake.url, { clock });

    await runPerfSuite(db, {
      run_id: RUN_ID,
      model_name: "fake-model",
      provenance: PROVENANCE,
      client,
      clock,
      readers,
      prefillReason: "prefill is outside the invalid-reader-samples slice",
      decodeTokens: 1,
      concurrencyPromptWords: 4,
    });

    return listPerfRuns(db, { run_id: RUN_ID });
  }

  async function runPeakRssScenario(value: number | null): Promise<PerfRunRow[]> {
    return await runScenario({ peakRss: () => value });
  }

  async function runIoScenario(
    io0: IoSampleSpec,
    io1: IoSampleSpec,
  ): Promise<{ rows: PerfRunRow[]; ioCalls: number }> {
    let ioCalls = 0;
    const rows = await runScenario({
      io: () => {
        ioCalls += 1;
        const spec = ioCalls === 1 ? io0 : io1;
        return typeof spec === "function" ? spec() : spec;
      },
    });
    return { rows, ioCalls };
  }

  function expectBothSsdMetrics(rows: PerfRunRow[], expected: MetricValue): void {
    expect(metricOf(rows, "ssd_read_bytes")).toEqual(expected);
    expect(metricOf(rows, "ssd_write_bytes")).toEqual(expected);
  }

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    for (const engine of engines.splice(0)) engine.stop();
    db.close();
  });

  test("P1 a zero peak RSS is an invalid sample", async () => {
    const value = 0;
    const rows = await runPeakRssScenario(value);

    expect(metricOf(rows, "peak_rss_bytes")).toEqual(
      unavailableMetric(peakRssInvalidReason(value)),
    );
  });

  test("P2 a negative peak RSS is an invalid sample", async () => {
    const value = -4096;
    const rows = await runPeakRssScenario(value);

    expect(metricOf(rows, "peak_rss_bytes")).toEqual(
      unavailableMetric(peakRssInvalidReason(value)),
    );
  });

  test("P3 a NaN peak RSS is an invalid sample", async () => {
    const value = Number.NaN;
    const rows = await runPeakRssScenario(value);

    expect(metricOf(rows, "peak_rss_bytes")).toEqual(
      unavailableMetric(peakRssInvalidReason(value)),
    );
  });

  test("P4 a fractional peak RSS is an invalid sample", async () => {
    const value = 1.5;
    const rows = await runPeakRssScenario(value);

    expect(metricOf(rows, "peak_rss_bytes")).toEqual(
      unavailableMetric(peakRssInvalidReason(value)),
    );
  });

  test("P5 an unsafe integer peak RSS is an invalid sample", async () => {
    const value = 2 ** 53 + 2;
    const rows = await runPeakRssScenario(value);

    expect(metricOf(rows, "peak_rss_bytes")).toEqual(
      unavailableMetric(peakRssInvalidReason(value)),
    );
  });

  test("P6 guard: a positive safe integer peak RSS records ok", async () => {
    const rows = await runPeakRssScenario(2_000_000_000);

    expect(metricOf(rows, "peak_rss_bytes")).toEqual({ value: 2000000000, status: "ok" });
  });

  test("P7 guard: a null peak RSS still records no sample", async () => {
    const rows = await runPeakRssScenario(null);

    expect(metricOf(rows, "peak_rss_bytes")).toEqual(
      unavailableMetric("peak-RSS reader returned no sample"),
    );
  });

  test("I1 a negative byte count in the start sample invalidates both ssd metrics", async () => {
    const io0 = { readBytes: -1, writeBytes: 10 };
    const io1 = { readBytes: 5000, writeBytes: 30 };

    const { rows, ioCalls } = await runIoScenario(io0, io1);

    expect(ioCalls).toBe(2);
    expectBothSsdMetrics(rows, unavailableMetric(ioInvalidReason(io0)));
  });

  test("I2 a fractional byte count in the end sample invalidates both ssd metrics", async () => {
    const io0 = { readBytes: 1000, writeBytes: 10 };
    const io1 = { readBytes: 5000.5, writeBytes: 30 };

    const { rows, ioCalls } = await runIoScenario(io0, io1);

    expect(ioCalls).toBe(2);
    expectBothSsdMetrics(rows, unavailableMetric(ioInvalidReason(io1)));
  });

  test("I2b a fractional write count alone in the end sample invalidates both ssd metrics", async () => {
    const io0 = { readBytes: 1000, writeBytes: 10 };
    const io1 = { readBytes: 5000, writeBytes: 30.5 };

    const { rows, ioCalls } = await runIoScenario(io0, io1);

    expect(ioCalls).toBe(2);
    expectBothSsdMetrics(rows, unavailableMetric(ioInvalidReason(io1)));
  });

  test("I3 the invalid start sample wins when both samples are invalid", async () => {
    const io0 = { readBytes: Number.NaN, writeBytes: 1 };
    const io1 = { readBytes: 2, writeBytes: Number.POSITIVE_INFINITY };

    const { rows, ioCalls } = await runIoScenario(io0, io1);

    expect(ioCalls).toBe(2);
    expectBothSsdMetrics(rows, unavailableMetric(ioInvalidReason(io0)));
  });

  test("I4 guard: a throwing start reader still records the reader failure", async () => {
    const io0 = (): IoByteCounts | null => {
      throw new Error("boom");
    };
    const io1 = { readBytes: -1, writeBytes: 0 };

    const { rows, ioCalls } = await runIoScenario(io0, io1);

    expect(ioCalls).toBe(2);
    expectBothSsdMetrics(rows, unavailableMetric("I/O reader failed: boom"));
  });

  test("I5 guard: a null start sample still records no sample", async () => {
    const io1 = { readBytes: 5000, writeBytes: 30 };

    const { rows, ioCalls } = await runIoScenario(null, io1);

    expect(ioCalls).toBe(2);
    expectBothSsdMetrics(rows, unavailableMetric("I/O reader returned no sample"));
  });

  test("I5b an invalid end sample wins over a null start sample", async () => {
    const io1 = { readBytes: -5, writeBytes: 30 };

    const { rows, ioCalls } = await runIoScenario(null, io1);

    expect(ioCalls).toBe(2);
    expectBothSsdMetrics(rows, unavailableMetric(ioInvalidReason(io1)));
  });

  test("I6 guard: non-negative safe integer counters record their deltas", async () => {
    const { rows, ioCalls } = await runIoScenario(
      { readBytes: 1000, writeBytes: 10 },
      { readBytes: 5000, writeBytes: 30 },
    );

    expect(ioCalls).toBe(2);
    expect(metricOf(rows, "ssd_read_bytes")).toEqual({ value: 4000, status: "ok" });
    expect(metricOf(rows, "ssd_write_bytes")).toEqual({ value: 20, status: "ok" });
  });
});
