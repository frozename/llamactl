// Part of #521

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfEngineClient } from "../../src/perf/client.js";
import type { PerfSuiteOptions } from "../../src/perf/runner.js";

import { createPerfHostReaders, listPerfRuns, runPerfSuite } from "../../src/index.js";
import { parseProcIo } from "../../src/perf/normalise.js";

const RUN_ID = "run-perf-proc-io-decimal";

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

const stubEngine: PerfEngineClient = {
  listModels: () => Promise.reject(new Error("stub engine")),
  tokenize: () => Promise.reject(new Error("stub engine")),
  streamCompletion: () => Promise.reject(new Error("stub engine")),
  streamChat: () => Promise.reject(new Error("stub engine")),
};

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

function ioThenStatusReadFile(
  ioText: (ioRead: number) => string,
): (path: string) => Promise<string> {
  let ioReads = 0;
  return (path: string): Promise<string> => {
    if (path === "/proc/4242/io") {
      ioReads += 1;
      return Promise.resolve(ioText(ioReads));
    }
    if (path === "/proc/4242/status") return Promise.resolve("Name:\tx\nVmHWM:\t 1024 kB\n");
    return Promise.reject(new Error(`unexpected proc read: ${path}`));
  };
}

describe("#521 /proc io decimal parsing", () => {
  test("rejects a blank read_bytes value", () => {
    expect(parseProcIo("read_bytes:\nwrite_bytes: 8192\n")).toBeNull();
  });

  test("rejects a blank write_bytes value", () => {
    expect(parseProcIo("read_bytes: 4096\nwrite_bytes:   \n")).toBeNull();
  });

  test("rejects a hexadecimal read_bytes value", () => {
    expect(parseProcIo("read_bytes: 0x10\nwrite_bytes: 8192\n")).toBeNull();
  });

  test("rejects an exponential read_bytes value", () => {
    expect(parseProcIo("read_bytes: 1e3\nwrite_bytes: 8192\n")).toBeNull();
  });

  test("rejects a signed read_bytes value", () => {
    expect(parseProcIo("read_bytes: +5\nwrite_bytes: 8192\n")).toBeNull();
  });

  test("runPerfSuite records no sample when the blank start sample is invalid", async () => {
    const rows = await runSuiteWithLinuxReadFile(
      ioThenStatusReadFile((ioRead) =>
        ioRead === 1 ? "read_bytes:\nwrite_bytes:\n" : "read_bytes: 4096\nwrite_bytes: 8192\n",
      ),
    );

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
  });

  test("guard: realistic /proc io text parses both byte counters", () => {
    expect(
      parseProcIo(
        "rchar: 10\nwchar: 20\nsyscr: 1\nsyscw: 1\nread_bytes: 4096\nwrite_bytes: 8192\ncancelled_write_bytes: 0\n",
      ),
    ).toEqual({ readBytes: 4096, writeBytes: 8192 });
  });

  test("guard: real zero byte counters are preserved", () => {
    expect(parseProcIo("read_bytes: 0\nwrite_bytes: 0\n")).toEqual({
      readBytes: 0,
      writeBytes: 0,
    });
  });

  test("guard: tab and trailing-space padding still parse", () => {
    expect(parseProcIo("read_bytes:\t4096 \nwrite_bytes:  8192\t\n")).toEqual({
      readBytes: 4096,
      writeBytes: 8192,
    });
  });

  test("guard: valid start and end samples record their I/O deltas", async () => {
    const rows = await runSuiteWithLinuxReadFile(
      ioThenStatusReadFile((ioRead) =>
        ioRead === 1
          ? "read_bytes: 100\nwrite_bytes: 200\n"
          : "read_bytes: 4196\nwrite_bytes: 8392\n",
      ),
    );

    expect(metricOf(rows, "ssd_read_bytes")).toEqual({ status: "ok", value: 4096 });
    expect(metricOf(rows, "ssd_write_bytes")).toEqual({ status: "ok", value: 8192 });
  });
});
