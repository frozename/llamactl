// Pins the guards and byte handling of the raw `proc_pid_rusage` struct
// decoders: struct size, DataView byteOffset, little-endian counter reads and
// the exact-integer refusal bounds.
import { describe, expect, test } from "bun:test";

import {
  decodeRusageInfoV2Io,
  decodeRusageInfoV4LifetimeMaxFootprint,
  RI_DISKIO_BYTESREAD_OFFSET,
  RI_DISKIO_BYTESWRITTEN_OFFSET,
  RI_LIFETIME_MAX_PHYS_FOOTPRINT_OFFSET,
  RUSAGE_INFO_V2,
  RUSAGE_INFO_V2_SIZE,
  RUSAGE_INFO_V4,
  RUSAGE_INFO_V4_SIZE,
} from "../../src/perf/normalise.js";

// One past the largest integer a JavaScript number holds exactly.
const BEYOND_SAFE_INTEGER = 9_007_199_254_740_992n;
const SAFE_INTEGER_CEILING = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_U64 = 18_446_744_073_709_551_615n;

// Builds a raw rusage_info_v2 buffer carrying the two diskio counters.
// `headBytes` keeps that many filler bytes in front of the struct, so the
// returned view has a non-zero byteOffset into its backing ArrayBuffer that the
// decoder has to honour.
function rusageV2Bytes(readBytes: bigint, writeBytes: bigint, headBytes = 0): Uint8Array {
  const backing = new Uint8Array(headBytes + RUSAGE_INFO_V2_SIZE);
  const view = new DataView(backing.buffer, backing.byteOffset + headBytes, RUSAGE_INFO_V2_SIZE);
  view.setBigUint64(RI_DISKIO_BYTESREAD_OFFSET, readBytes, true);
  view.setBigUint64(RI_DISKIO_BYTESWRITTEN_OFFSET, writeBytes, true);
  return backing.subarray(headBytes);
}

// Builds a raw rusage_info_v4 buffer carrying ri_lifetime_max_phys_footprint.
function rusageV4Bytes(footprint: bigint, headBytes = 0): Uint8Array {
  const backing = new Uint8Array(headBytes + RUSAGE_INFO_V4_SIZE);
  const view = new DataView(backing.buffer, backing.byteOffset + headBytes, RUSAGE_INFO_V4_SIZE);
  view.setBigUint64(RI_LIFETIME_MAX_PHYS_FOOTPRINT_OFFSET, footprint, true);
  return backing.subarray(headBytes);
}

// Overwrites 8 bytes of a view with a spelled-out little-endian byte run.
function writeLittleEndian(bytes: Uint8Array, offset: number, run: readonly number[]): void {
  bytes.subarray(offset, offset + 8).set(run);
}

describe("decodeRusageInfoV2Io", () => {
  test("pins the rusage_info_v2 struct layout the decoder reads", () => {
    expect(RUSAGE_INFO_V2).toBe(2);
    expect(RUSAGE_INFO_V2_SIZE).toBe(160);
    expect(RI_DISKIO_BYTESREAD_OFFSET).toBe(144);
    expect(RI_DISKIO_BYTESWRITTEN_OFFSET).toBe(152);
    expect(RI_DISKIO_BYTESREAD_OFFSET + 8).toBe(RI_DISKIO_BYTESWRITTEN_OFFSET);
    expect(RI_DISKIO_BYTESWRITTEN_OFFSET + 8).toBe(RUSAGE_INFO_V2_SIZE);
  });

  test("decodes both counters from an exactly 160-byte buffer, in order (kills: a guard that refuses the exact struct size, and a swapped read/write pair)", () => {
    expect(decodeRusageInfoV2Io(rusageV2Bytes(4096n, 8192n))).toEqual({
      ri_diskio_bytesread: 4096,
      ri_diskio_byteswritten: 8192,
    });
  });

  test("reads each counter little-endian, in buffer byte order (kills: a big-endian getBigUint64 read)", () => {
    const bytes = rusageV2Bytes(0n, 0n);
    writeLittleEndian(bytes, RI_DISKIO_BYTESREAD_OFFSET, [1, 2, 3, 4, 0, 0, 0, 0]);
    writeLittleEndian(bytes, RI_DISKIO_BYTESWRITTEN_OFFSET, [5, 6, 7, 8, 0, 0, 0, 0]);
    expect(decodeRusageInfoV2Io(bytes)).toEqual({
      ri_diskio_bytesread: 67_305_985,
      ri_diskio_byteswritten: 134_678_021,
    });
  });

  test("reads through the buffer's byteOffset when the struct sits inside a larger ArrayBuffer (kills: a DataView built without byteOffset)", () => {
    const bytes = rusageV2Bytes(4096n, 8192n, 8);
    expect(bytes.byteOffset).toBe(8);
    expect(bytes.byteLength).toBe(160);
    expect(decodeRusageInfoV2Io(bytes)).toEqual({
      ri_diskio_bytesread: 4096,
      ri_diskio_byteswritten: 8192,
    });
  });

  test("refuses a 159-byte buffer without throwing (kills: the size guard removed, or weakened below 160)", () => {
    const bytes = rusageV2Bytes(4096n, 8192n).subarray(0, 159);
    expect(() => decodeRusageInfoV2Io(bytes)).not.toThrow();
    expect(decodeRusageInfoV2Io(bytes)).toBeNull();
  });

  test("refuses a 152-byte buffer that has room for the read counter but not the write counter (kills: a guard anchored on the read counter's offset)", () => {
    const bytes = rusageV2Bytes(4096n, 8192n).subarray(0, 152);
    expect(() => decodeRusageInfoV2Io(bytes)).not.toThrow();
    expect(decodeRusageInfoV2Io(bytes)).toBeNull();
  });

  test("refuses a 0-byte buffer (kills: the size guard deleted outright)", () => {
    expect(decodeRusageInfoV2Io(new Uint8Array(0))).toBeNull();
  });

  test("refuses a short buffer whose view has a non-zero byteOffset (kills: a guard measured on the backing ArrayBuffer)", () => {
    const bytes = rusageV2Bytes(4096n, 8192n, 8).subarray(0, 159);
    expect(bytes.buffer.byteLength).toBe(168);
    expect(decodeRusageInfoV2Io(bytes)).toBeNull();
  });

  test("decodes an exact Number.MAX_SAFE_INTEGER in both counters (kills: the overflow comparison turned from > into >=)", () => {
    expect(decodeRusageInfoV2Io(rusageV2Bytes(SAFE_INTEGER_CEILING, SAFE_INTEGER_CEILING))).toEqual(
      {
        ri_diskio_bytesread: Number.MAX_SAFE_INTEGER,
        ri_diskio_byteswritten: Number.MAX_SAFE_INTEGER,
      },
    );
  });

  test("refuses a read counter one past Number.MAX_SAFE_INTEGER while the write counter is exact (kills: the read half of the overflow check dropped)", () => {
    expect(decodeRusageInfoV2Io(rusageV2Bytes(BEYOND_SAFE_INTEGER, 4096n))).toBeNull();
  });

  test("refuses a write counter one past Number.MAX_SAFE_INTEGER while the read counter is exact (kills: the write half of the overflow check dropped)", () => {
    expect(decodeRusageInfoV2Io(rusageV2Bytes(4096n, BEYOND_SAFE_INTEGER))).toBeNull();
  });

  test("refuses a full-width u64 counter in either slot (kills: a signed read that turns 2**64-1 into -1)", () => {
    expect(decodeRusageInfoV2Io(rusageV2Bytes(MAX_U64, 4096n))).toBeNull();
    expect(decodeRusageInfoV2Io(rusageV2Bytes(4096n, MAX_U64))).toBeNull();
  });

  test("decodes zeroed counters as zeros, since v2 has no unset-counter rule", () => {
    expect(decodeRusageInfoV2Io(rusageV2Bytes(0n, 0n))).toEqual({
      ri_diskio_bytesread: 0,
      ri_diskio_byteswritten: 0,
    });
  });
});

describe("decodeRusageInfoV4LifetimeMaxFootprint", () => {
  test("reads a set footprint through the buffer's byteOffset, little-endian (kills: a DataView built without byteOffset, a big-endian read)", () => {
    expect(RUSAGE_INFO_V4).toBe(4);
    expect(RUSAGE_INFO_V4_SIZE).toBe(296);
    expect(RI_LIFETIME_MAX_PHYS_FOOTPRINT_OFFSET).toBe(240);

    const bytes = rusageV4Bytes(0n, 8);
    writeLittleEndian(bytes, RI_LIFETIME_MAX_PHYS_FOOTPRINT_OFFSET, [0, 0, 0, 0, 7, 0, 0, 0]);
    expect(bytes.byteOffset).toBe(8);
    expect(decodeRusageInfoV4LifetimeMaxFootprint(bytes)).toBe(7 * 2 ** 32);
  });

  test("decodes an exact Number.MAX_SAFE_INTEGER footprint (kills: the footprint comparison turned from > into >=)", () => {
    expect(decodeRusageInfoV4LifetimeMaxFootprint(rusageV4Bytes(SAFE_INTEGER_CEILING))).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  test("refuses a footprint one past Number.MAX_SAFE_INTEGER (kills: the footprint overflow guard removed)", () => {
    expect(decodeRusageInfoV4LifetimeMaxFootprint(rusageV4Bytes(BEYOND_SAFE_INTEGER))).toBeNull();
    expect(decodeRusageInfoV4LifetimeMaxFootprint(rusageV4Bytes(MAX_U64))).toBeNull();
  });

  test("refuses a zeroed footprint instead of reporting a 0-byte peak (kills: the V4 zero refusal removed)", () => {
    expect(decodeRusageInfoV4LifetimeMaxFootprint(rusageV4Bytes(0n))).toBeNull();
    expect(decodeRusageInfoV4LifetimeMaxFootprint(new Uint8Array(296))).toBeNull();
  });

  test("refuses a 295-byte view whose backing ArrayBuffer is longer (kills: a guard measured on the backing ArrayBuffer)", () => {
    const bytes = rusageV4Bytes(7_340_032n, 8).subarray(0, 295);
    expect(bytes.buffer.byteLength).toBe(304);
    expect(decodeRusageInfoV4LifetimeMaxFootprint(bytes)).toBeNull();
  });
});
