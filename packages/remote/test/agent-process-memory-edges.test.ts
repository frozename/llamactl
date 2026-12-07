// Part of #335: pins process-memory decoder offsets, safe-integer guards, procfs line rules and missing-reader paths.
import { describe, expect, test } from "bun:test";

import {
  createProcessMemoryReader,
  decodeDarwinRusageV0,
  parseLinuxProcStatusMemory,
} from "../src/server/process-memory.js";

function rusageBytes(length: number, resident: bigint, phys: bigint, start = 0): Uint8Array {
  const buf = new Uint8Array(length);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setBigUint64(start + 64, resident, true);
  view.setBigUint64(start + 72, phys, true);
  return buf;
}

describe("decodeDarwinRusageV0", () => {
  test("E1: reads resident/phys at offsets 64/72 inside an outer offset", () => {
    const buf = rusageBytes(112, 300n, 180n, 8);
    const decoded = decodeDarwinRusageV0(buf.subarray(8, 104));
    expect(decoded).toEqual({ residentBytes: 300, physFootprintBytes: 180 });
  });

  test("E2: rejects an unsafe resident value", () => {
    const buf = rusageBytes(96, BigInt(Number.MAX_SAFE_INTEGER) + 1n, 5n);
    expect(decodeDarwinRusageV0(buf)).toBeNull();
  });

  test("E3: accepts fields at exactly MAX_SAFE_INTEGER", () => {
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    const decoded = decodeDarwinRusageV0(rusageBytes(96, max, max));
    expect(decoded).toEqual({
      residentBytes: Number.MAX_SAFE_INTEGER,
      physFootprintBytes: Number.MAX_SAFE_INTEGER,
    });
  });

  test("E4: ignores trailing bytes past the header", () => {
    const decoded = decodeDarwinRusageV0(rusageBytes(128, 7n, 9n));
    expect(decoded).toEqual({ residentBytes: 7, physFootprintBytes: 9 });
  });
});

describe("parseLinuxProcStatusMemory", () => {
  test("L1: skips lines whose byte conversion is unsafe, keeps the rest", () => {
    const parsed = parseLinuxProcStatusMemory("RssAnon:\t9007199254740991 kB\nRssFile:\t10 kB\n");
    expect(parsed).toEqual({
      rssAnonBytes: null,
      rssFileBytes: 10240,
      rssShmemBytes: null,
      swapBytes: null,
    });
  });

  test("L2: the last occurrence of a key wins", () => {
    const parsed = parseLinuxProcStatusMemory("RssAnon:\t10 kB\nRssAnon:\t20 kB\n");
    expect(parsed).toEqual({
      rssAnonBytes: 20480,
      rssFileBytes: null,
      rssShmemBytes: null,
      swapBytes: null,
    });
  });

  test("L3: prefixed keys, non-kB units and leading spaces are ignored", () => {
    const parsed = parseLinuxProcStatusMemory(
      "XRssAnon:\t10 kB\nRssAnon:\t10 MB\n RssFile:\t10 kB\nRssShmem: 7 kB\n",
    );
    expect(parsed).toEqual({
      rssAnonBytes: null,
      rssFileBytes: null,
      rssShmemBytes: 7168,
      swapBytes: null,
    });
  });

  test("L4: a CRLF line does not match", () => {
    expect(parseLinuxProcStatusMemory("RssAnon:\t10 kB\r\n")).toBeNull();
  });
});

describe("createProcessMemoryReader", () => {
  test("R1: each Linux part is safe but their sum is not", () => {
    const reader = createProcessMemoryReader({
      platform: "linux",
      readLinuxProcStatus: () => "RssAnon:\t8796093022207 kB\nVmSwap:\t1024 kB\n",
    });
    expect(reader()).toEqual({
      footprint: {
        status: "unavailable",
        bytes: null,
        source: "linux:/proc/self/status RssAnon+VmSwap",
      },
      rssAnonBytes: 9007199254739968,
      rssFileBytes: null,
      rssShmemBytes: null,
      swapBytes: 1048576,
    });
  });

  test("R2: missing readLinuxProcStatus yields a bare unavailable footprint", () => {
    const reader = createProcessMemoryReader({ platform: "linux" });
    expect(reader()).toEqual({
      footprint: {
        status: "unavailable",
        bytes: null,
        source: "linux:/proc/self/status RssAnon+VmSwap",
      },
    });
  });

  test("R3: a null parse yields the same bare unavailable footprint", () => {
    const reader = createProcessMemoryReader({
      platform: "linux",
      readLinuxProcStatus: () => "Name:\tx\n",
    });
    expect(reader()).toEqual({
      footprint: {
        status: "unavailable",
        bytes: null,
        source: "linux:/proc/self/status RssAnon+VmSwap",
      },
    });
  });

  test("R4: darwin without a reader, or with an undecodable buffer, is unavailable", () => {
    expect(createProcessMemoryReader({ platform: "darwin" })()).toEqual({
      footprint: {
        status: "unavailable",
        bytes: null,
        source: "darwin:proc_pid_rusage ri_phys_footprint",
      },
    });
    expect(
      createProcessMemoryReader({
        platform: "darwin",
        readDarwinRusageV0: () => new Uint8Array(95),
      })(),
    ).toEqual({
      footprint: {
        status: "unavailable",
        bytes: null,
        source: "darwin:proc_pid_rusage ri_phys_footprint",
      },
    });
  });
});
