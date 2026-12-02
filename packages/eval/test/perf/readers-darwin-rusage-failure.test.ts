// RED pins for #521: a failed macOS proc_pid_rusage call must reject with
// the pid, flavor and return code instead of being flattened to null. The
// rusage seam is injected in every case, so no test reaches the real FFI.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfSuiteOptions } from "../../src/perf/runner.js";

import {
  createHttpPerfEngineClient,
  createPerfHostReaders,
  ensureMatrixSchema,
  listPerfRuns,
  runPerfSuite,
} from "../../src/index.js";
import { createManualClock, startFakeEngine } from "./fake-engine.js";

const NO_PROC_READ = "darwin host readers must not read /proc";

function darwinHost(opts: {
  pid: number | null | (() => number | null);
  procPidRusage: (pid: number, flavor: number, buffer: Uint8Array) => number | Promise<number>;
}): ReturnType<typeof createPerfHostReaders> {
  return createPerfHostReaders({
    pid: opts.pid,
    platform: "darwin",
    readFile: () => Promise.reject(new Error(NO_PROC_READ)),
    procPidRusage: opts.procPidRusage,
  });
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err;
  }
}

function expectErrorMessage(err: unknown, message: string): void {
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe(message);
}

function writeRusageIo(buffer: Uint8Array, readBytes: bigint, writeBytes: bigint): void {
  const view = new DataView(buffer.buffer, buffer.byteOffset);
  view.setBigUint64(144, readBytes, true);
  view.setBigUint64(152, writeBytes, true);
}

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

describe("#521 darwin perf host reader failures", () => {
  test("D1 a failed V2 io rusage call rejects with pid flavor and rc", async () => {
    const { readers } = darwinHost({ pid: 4242, procPidRusage: () => -1 });

    expect(readers.io).toBeDefined();
    const err = await rejectionOf(Promise.resolve().then(() => readers.io!()));
    expectErrorMessage(err, "proc_pid_rusage(4242, RUSAGE_INFO_V2) returned -1");
  });

  test("D2 a failed V4 peak-RSS rusage call rejects with pid flavor and rc", async () => {
    const { readers } = darwinHost({ pid: 4242, procPidRusage: () => 1 });

    expect(readers.peakRss).toBeDefined();
    const err = await rejectionOf(Promise.resolve().then(() => readers.peakRss!()));
    expectErrorMessage(err, "proc_pid_rusage(4242, RUSAGE_INFO_V4) returned 1");
  });

  test("D3 a throwing rusage call propagates its own error unchanged", async () => {
    const failure = new Error("dlopen failed");
    const { readers } = darwinHost({
      pid: 4242,
      procPidRusage: () => {
        throw failure;
      },
    });

    expect(readers.io).toBeDefined();
    expect(readers.peakRss).toBeDefined();
    const ioErr = await rejectionOf(Promise.resolve().then(() => readers.io!()));
    const rssErr = await rejectionOf(Promise.resolve().then(() => readers.peakRss!()));
    expect(ioErr).toBeInstanceOf(Error);
    expect(rssErr).toBeInstanceOf(Error);
    expect(ioErr).toBe(failure);
    expect(rssErr).toBe(failure);
    expectErrorMessage(ioErr, "dlopen failed");
    expectErrorMessage(rssErr, "dlopen failed");
  });

  test("D4 each failed io read names the live pid getter value", async () => {
    let currentPid: number | null = 1111;
    const { readers } = darwinHost({ pid: () => currentPid, procPidRusage: () => -1 });

    expect(readers.io).toBeDefined();
    const first = await rejectionOf(Promise.resolve().then(() => readers.io!()));
    expectErrorMessage(first, "proc_pid_rusage(1111, RUSAGE_INFO_V2) returned -1");

    currentPid = 2222;
    const second = await rejectionOf(Promise.resolve().then(() => readers.io!()));
    expectErrorMessage(second, "proc_pid_rusage(2222, RUSAGE_INFO_V2) returned -1");
  });

  test("D5 runPerfSuite records the darwin rusage failure reasons", async () => {
    const clock = createManualClock();
    const engine = startFakeEngine({
      clock,
      ctx: 40960,
      acceptance: "llamacpp",
      ttftMs: 250,
      tokenMs: 20,
      promptTps: 900,
      decodeTps: 50,
    });
    const client = createHttpPerfEngineClient(engine.url, { clock });
    const host = darwinHost({ pid: 4242, procPidRusage: () => -1 });
    const opts: PerfSuiteOptions = {
      run_id: "run-darwin-rusage-failure",
      model_name: "fake-model",
      provenance: PROVENANCE,
      client,
      clock,
      readers: host.readers,
      readerReasons: host.reasons,
    };
    const db = new Database(":memory:");
    try {
      ensureMatrixSchema(db);
      await runPerfSuite(db, opts);
      const rows = listPerfRuns(db, { run_id: "run-darwin-rusage-failure" });
      const ioReason = "I/O reader failed: proc_pid_rusage(4242, RUSAGE_INFO_V2) returned -1";
      expect(metricOf(rows, "ssd_read_bytes")).toEqual({
        status: "unavailable",
        value: null,
        reason: ioReason,
      });
      expect(metricOf(rows, "ssd_write_bytes")).toEqual({
        status: "unavailable",
        value: null,
        reason: ioReason,
      });
      expect(metricOf(rows, "peak_rss_bytes")).toEqual({
        status: "unavailable",
        value: null,
        reason: "peak-RSS reader failed: proc_pid_rusage(4242, RUSAGE_INFO_V4) returned -1",
      });
    } finally {
      engine.stop();
      db.close();
    }
  });

  test("G1 guard: an unsafe successful io counter still resolves null", async () => {
    const { readers } = darwinHost({
      pid: 4242,
      procPidRusage: (_pid, _flavor, buffer) => {
        writeRusageIo(buffer, 2n ** 53n + 1n, 1n);
        return 0;
      },
    });

    expect(readers.io).toBeDefined();
    expect(await readers.io!()).toBeNull();
  });

  test("G2 guard: a zero successful V4 lifetime footprint still resolves null", async () => {
    const { readers } = darwinHost({ pid: 4242, procPidRusage: () => 0 });

    expect(readers.peakRss).toBeDefined();
    expect(await readers.peakRss!()).toBeNull();
  });

  test("G3 guard: a null pid getter rejects before any rusage call", async () => {
    let rusageCalls = 0;
    const { readers } = darwinHost({
      pid: () => null,
      procPidRusage: () => {
        rusageCalls += 1;
        return 0;
      },
    });

    expect(readers.io).toBeDefined();
    expect(readers.peakRss).toBeDefined();
    const ioErr = await rejectionOf(Promise.resolve().then(() => readers.io!()));
    const rssErr = await rejectionOf(Promise.resolve().then(() => readers.peakRss!()));
    expectErrorMessage(ioErr, "engine PID not known when the reader ran");
    expectErrorMessage(rssErr, "engine PID not known when the reader ran");
    expect(rusageCalls).toBe(0);
  });
});
