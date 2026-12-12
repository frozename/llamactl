// Part of #521

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfEngineClient } from "../../src/perf/client.js";
import type { PerfSuiteOptions } from "../../src/perf/runner.js";

import { createPerfHostReaders, listPerfRuns, runPerfSuite } from "../../src/index.js";

const RUN_ID = "run-perf-linux-read-failure";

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

const IO_EACCES = "EACCES: permission denied, open '/proc/4242/io'";
const STATUS_ENOENT = "ENOENT: no such file or directory, open '/proc/4242/status'";

const stubEngine: PerfEngineClient = {
  listModels: () => Promise.reject(new Error("stub engine")),
  tokenize: () => Promise.reject(new Error("stub engine")),
  streamCompletion: () => Promise.reject(new Error("stub engine")),
  streamChat: () => Promise.reject(new Error("stub engine")),
};

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err;
  }
}

function metricOf(rows: PerfRunRow[], name: string): MetricValue {
  const row = rows.find((r) => r.metric_name === name);
  if (row === undefined) throw new Error(`missing perf metric ${name}`);
  return row.metric;
}

async function runSuiteWithLinuxReadFile(
  readFile: (path: string) => Promise<string>,
): Promise<PerfRunRow[]> {
  const host = createPerfHostReaders({
    pid: 4242,
    platform: "linux",
    readFile,
  });
  const opts: PerfSuiteOptions = {
    run_id: RUN_ID,
    model_name: "stub-model",
    provenance: PROVENANCE,
    client: stubEngine,
    clock: { now: () => 0 },
    ctx: 40960,
    readers: host.readers,
    readerReasons: host.reasons,
  };
  const db = new Database(":memory:");
  try {
    await runPerfSuite(db, opts);
    return listPerfRuns(db, { run_id: RUN_ID });
  } finally {
    db.close();
  }
}

describe("#521 linux perf host reader failures", () => {
  test("linux io reader rejects with the /proc io read error", async () => {
    const { readers } = createPerfHostReaders({
      pid: 4242,
      platform: "linux",
      readFile: (path) =>
        path === "/proc/4242/io"
          ? Promise.reject(new Error(IO_EACCES))
          : Promise.resolve("VmHWM:\t 1024 kB\n"),
    });

    expect(typeof readers.io).toBe("function");
    const err = await rejectionOf(Promise.resolve().then(() => readers.io!()));
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(IO_EACCES);
  });

  test("linux peak-RSS reader rejects with the /proc status read error", async () => {
    const { readers } = createPerfHostReaders({
      pid: 4242,
      platform: "linux",
      readFile: (path) =>
        path === "/proc/4242/status"
          ? Promise.reject(new Error(STATUS_ENOENT))
          : Promise.resolve("read_bytes: 1\nwrite_bytes: 1\n"),
    });

    expect(typeof readers.peakRss).toBe("function");
    const err = await rejectionOf(Promise.resolve().then(() => readers.peakRss!()));
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(STATUS_ENOENT);
  });

  test("runPerfSuite records linux read failures with the reader error messages", async () => {
    const rows = await runSuiteWithLinuxReadFile((path) => {
      if (path === "/proc/4242/io") return Promise.reject(new Error(IO_EACCES));
      if (path === "/proc/4242/status") return Promise.reject(new Error(STATUS_ENOENT));
      return Promise.reject(new Error(`unexpected proc read: ${path}`));
    });

    expect(metricOf(rows, "ssd_read_bytes")).toEqual({
      status: "unavailable",
      value: null,
      reason: `I/O reader failed: ${IO_EACCES}`,
    });
    expect(metricOf(rows, "ssd_write_bytes")).toEqual({
      status: "unavailable",
      value: null,
      reason: `I/O reader failed: ${IO_EACCES}`,
    });
    expect(metricOf(rows, "peak_rss_bytes")).toEqual({
      status: "unavailable",
      value: null,
      reason: `peak-RSS reader failed: ${STATUS_ENOENT}`,
    });
  });

  test("guard: unparseable /proc text still resolves null and records no sample", async () => {
    const readFile = (path: string): Promise<string> => {
      if (path === "/proc/4242/io") return Promise.resolve("rchar: 1\n");
      if (path === "/proc/4242/status") return Promise.resolve("Name:\tx\n");
      return Promise.reject(new Error(`unexpected proc read: ${path}`));
    };
    const { readers } = createPerfHostReaders({
      pid: 4242,
      platform: "linux",
      readFile,
    });

    expect(typeof readers.io).toBe("function");
    expect(typeof readers.peakRss).toBe("function");
    expect(await readers.io!()).toBeNull();
    expect(await readers.peakRss!()).toBeNull();

    const rows = await runSuiteWithLinuxReadFile(readFile);
    expect(metricOf(rows, "ssd_read_bytes")).toEqual({
      status: "unavailable",
      value: null,
      reason: "I/O reader returned no sample",
    });
    expect(metricOf(rows, "ssd_write_bytes")).toEqual({
      status: "unavailable",
      value: null,
      reason: "I/O reader returned no sample",
    });
    expect(metricOf(rows, "peak_rss_bytes")).toEqual({
      status: "unavailable",
      value: null,
      reason: "peak-RSS reader returned no sample",
    });
  });

  test("guard: darwin rusage failure status rejects with the rc", async () => {
    const { readers } = createPerfHostReaders({
      pid: 4242,
      platform: "darwin",
      readFile: () => Promise.reject(new Error("darwin host readers must not read /proc")),
      procPidRusage: () => -1,
    });

    expect(typeof readers.io).toBe("function");
    expect(typeof readers.peakRss).toBe("function");
    const ioErr = await rejectionOf(Promise.resolve().then(() => readers.io!()));
    const rssErr = await rejectionOf(Promise.resolve().then(() => readers.peakRss!()));
    expect(ioErr).toBeInstanceOf(Error);
    expect((ioErr as Error).message).toBe("proc_pid_rusage(4242, RUSAGE_INFO_V2) returned -1");
    expect(rssErr).toBeInstanceOf(Error);
    expect((rssErr as Error).message).toBe("proc_pid_rusage(4242, RUSAGE_INFO_V4) returned -1");
  });
});
