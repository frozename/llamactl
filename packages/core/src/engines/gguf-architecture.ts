// GGUF architecture reader for the libosmos adapter.
// osmos-api 934b51b9 tools/api/main.c reads general.architecture from the
// model file's own header (gguf_header) and dialect.c serves only exact
// matches. Null still means unknown (unreadable, truncated or past the
// 1 MiB scan) and the caller must not refuse on it. A header read to its
// end with no string general.architecture yields GGUF_ARCHITECTURE_NONE,
// because osmos-api exits on it.

import { closeSync, openSync, readSync } from "../safe-fs.js";

const GGUF_ARCH_SCAN_BYTES = 1 << 20;

// The architecture osmos-api 934b51b9 tools/api/main.c reports ("no chat
// dialect for its architecture (none)") when a readable header carries no
// string general.architecture. It is never a dialect, so the libosmos
// adapter refuses it.
export const GGUF_ARCHITECTURE_NONE = "(none)";

interface Cursor {
  buf: Buffer;
  pos: number;
}

function takeBytes(cursor: Cursor, len: bigint): Buffer | null {
  const remaining = BigInt(cursor.buf.length - cursor.pos);
  if (len > remaining) return null;
  const start = cursor.pos;
  cursor.pos += Number(len);
  return cursor.buf.subarray(start, cursor.pos);
}

function readU32(cursor: Cursor): number | null {
  const bytes = takeBytes(cursor, 4n);
  if (bytes === null) return null;
  return bytes.readUInt32LE(0);
}

function readU64(cursor: Cursor): bigint | null {
  const bytes = takeBytes(cursor, 8n);
  if (bytes === null) return null;
  return bytes.readBigUInt64LE(0);
}

function readString(cursor: Cursor): string | null {
  const len = readU64(cursor);
  if (len === null) return null;
  const bytes = takeBytes(cursor, len);
  return bytes === null ? null : bytes.toString("utf8");
}

function scalarWidth(type: number): number | null {
  switch (type) {
    case 0:
    case 1:
    case 7:
      return 1;
    case 2:
    case 3:
      return 2;
    case 4:
    case 5:
    case 6:
      return 4;
    case 10:
    case 11:
    case 12:
      return 8;
    default:
      return null;
  }
}

function skipString(cursor: Cursor): boolean {
  const len = readU64(cursor);
  return len !== null && takeBytes(cursor, len) !== null;
}

function skipStringElements(cursor: Cursor, count: bigint): boolean {
  for (let i = 0n; i < count; i += 1n) {
    if (!skipString(cursor)) return false;
  }
  return true;
}

function skipArray(cursor: Cursor): boolean {
  const elemType = readU32(cursor);
  if (elemType === null) return false;
  const count = readU64(cursor);
  if (count === null) return false;
  if (elemType === 8) return skipStringElements(cursor, count);
  const width = scalarWidth(elemType);
  if (width === null) return false;
  return takeBytes(cursor, count * BigInt(width)) !== null;
}

function skipValue(cursor: Cursor, type: number): boolean {
  if (type === 8) return skipString(cursor);
  if (type === 9) return skipArray(cursor);
  const width = scalarWidth(type);
  if (width === null) return false;
  return takeBytes(cursor, BigInt(width)) !== null;
}

type KvRead = { kind: "skip" } | { kind: "found"; arch: string } | { kind: "invalid" };

function readKv(cursor: Cursor): KvRead {
  const key = readString(cursor);
  if (key === null) return { kind: "invalid" };
  const type = readU32(cursor);
  if (type === null) return { kind: "invalid" };
  if (key === "general.architecture") {
    if (type !== 8) return { kind: "found", arch: GGUF_ARCHITECTURE_NONE };
    // A truncated string value stays unknown; G7 depends on it.
    const arch = readString(cursor);
    return arch === null ? { kind: "invalid" } : { kind: "found", arch };
  }
  return skipValue(cursor, type) ? { kind: "skip" } : { kind: "invalid" };
}

function readArchitecture(cursor: Cursor): string | null {
  const kvCount = readU64(cursor);
  if (kvCount === null) return null;
  for (let i = 0n; i < kvCount; i += 1n) {
    const outcome = readKv(cursor);
    if (outcome.kind === "skip") continue;
    return outcome.kind === "found" ? outcome.arch : null;
  }
  return GGUF_ARCHITECTURE_NONE;
}

function parseHeader(buf: Buffer): string | null {
  const cursor: Cursor = { buf, pos: 0 };
  const magic = takeBytes(cursor, 4n);
  if (magic?.toString("utf8") !== "GGUF") return null;
  const version = readU32(cursor);
  if (version !== 2 && version !== 3) return null;
  const tensorCount = readU64(cursor);
  if (tensorCount === null) return null;
  return readArchitecture(cursor);
}

function readHead(path: string): Buffer | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(GGUF_ARCH_SCAN_BYTES);
    let filled = 0;
    while (filled < buf.length) {
      const n = readSync(fd, buf, filled, buf.length - filled, filled);
      if (n === 0) break;
      filled += n;
    }
    return filled === buf.length ? buf : buf.subarray(0, filled);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readGgufArchitecture(path: string): string | null {
  const head = readHead(path);
  if (head === null) return null;
  return parseHeader(head);
}
