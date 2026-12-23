import { MAX_TRANSFER_BYTES } from "@cell/contract";

export type ArchiveEntryInput =
  | { path: string; type: "file"; mode: number; mtime: number; data: Uint8Array }
  | { path: string; type: "directory"; mode: number; mtime: number }
  | { path: string; type: "symlink"; mode: number; mtime: number; link: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const blockSize = 512;
export type ArchiveWriterLimits = {
  /** Maximum number of entries accepted by this writer. Defaults to 100,000. */
  maxEntries?: number;
  /** Maximum PAX metadata bytes per entry. Defaults to 1 MiB. */
  maxPaxMetadataBytes?: number;
};

function encoded(value: string): Uint8Array {
  const bytes = encoder.encode(value);
  if (value.includes("\0") || decoder.decode(bytes) !== value)
    throw new Error("Invalid archive text");
  return bytes;
}

function compare(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function splitUstarPath(path: string): [string, string] | undefined {
  if (encoded(path).length <= 100) return [path, ""];
  for (let i = path.lastIndexOf("/", 155); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const name = path.slice(i + 1);
    if (encoded(name).length > 100) break;
    const prefix = path.slice(0, i);
    if (encoded(prefix).length <= 155 && encoded(name).length <= 100) return [name, prefix];
  }
  return undefined;
}

function paxRecord(key: string, value: string): Uint8Array {
  const body = `${key}=${value}\n`;
  const size = encoded(body).length;
  let length = size + 2;
  while (length !== size + String(length).length + 1) length = size + String(length).length + 1;
  return encoded(`${String(length)} ${body}`);
}

function header(
  name: string,
  prefix: string,
  typeFlag: string,
  mode: number,
  size: number,
  seconds: number,
  link: string,
): Uint8Array {
  const result = new Uint8Array(blockSize);
  const put = (offset: number, width: number, value: string): void => {
    const bytes = encoder.encode(value);
    if (bytes.length > width) throw new Error("Archive header field overflow");
    result.set(bytes, offset);
  };
  const number = (offset: number, length: number, value: number): void => {
    put(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
  };
  put(0, 100, name);
  number(100, 8, mode);
  number(108, 8, 0);
  number(116, 8, 0);
  number(124, 12, size);
  number(136, 12, seconds);
  result.fill(32, 148, 156);
  put(156, 1, typeFlag);
  put(157, 100, link);
  put(257, 6, "ustar\0");
  put(263, 2, "00");
  put(345, 155, prefix);
  number(
    148,
    8,
    result.reduce((sum, byte) => sum + byte, 0),
  );
  return result;
}

function padded(size: number): number {
  return Math.ceil(size / blockSize) * blockSize;
}

type Prepared = {
  entry: ArchiveEntryInput;
  name: string;
  prefix: string;
  link: string;
  pax: Uint8Array[];
  paxSize: number;
  size: number;
  seconds: number;
};

function validateVariant(entry: ArchiveEntryInput): void {
  const variant: Record<string, unknown> = entry;
  if (variant["type"] === "file") {
    if (!(variant["data"] instanceof Uint8Array)) throw new Error("Invalid archive file data");
    return;
  }
  if (variant["type"] === "symlink") {
    if (typeof variant["link"] !== "string" || variant["link"].length === 0)
      throw new Error("Invalid archive symlink target");
    return;
  }
  if (variant["type"] !== "directory") throw new Error("Invalid archive entry type");
}

function validatePath(path: string, previous: Uint8Array): Uint8Array {
  const pathBytes = encoded(path);
  if (
    path.includes("\\") ||
    path.split("/").some((part) => !part || part === "." || part === "..") ||
    compare(previous, pathBytes) >= 0
  )
    throw new Error("Invalid archive path or order");
  return pathBytes;
}

function validateMetadata(entry: ArchiveEntryInput): void {
  if (
    !Number.isSafeInteger(entry.mode) ||
    entry.mode < 0 ||
    entry.mode > 0o777 ||
    !Number.isSafeInteger(entry.mtime) ||
    entry.mtime < 0
  )
    throw new Error("Invalid archive metadata");
}

function prepareEntry(entry: ArchiveEntryInput, maxPax: number): Prepared {
  const size = entry.type === "file" ? entry.data.length : 0;
  const link = entry.type === "symlink" ? entry.link : "";
  const linkBytes = encoded(link);
  const parts = splitUstarPath(entry.path);
  const seconds = Math.floor(entry.mtime / 1000);
  const pax: Uint8Array[] = [];
  if (parts === undefined) pax.push(paxRecord("path", entry.path));
  if (linkBytes.length > 100) pax.push(paxRecord("linkpath", link));
  if (entry.mtime % 1000 !== 0 || seconds > 0o77777777777)
    pax.push(
      paxRecord("mtime", `${String(seconds)}.${String(entry.mtime % 1000).padStart(3, "0")}`),
    );
  const paxSize = pax.reduce((sum, item) => sum + item.length, 0);
  if (paxSize > maxPax) throw new Error("Archive metadata limit exceeded");
  return {
    entry,
    name: parts?.[0] ?? "PaxEntry",
    prefix: parts?.[1] ?? "",
    link: linkBytes.length > 100 ? "" : link,
    pax,
    paxSize,
    size,
    seconds: seconds > 0o77777777777 ? 0 : seconds,
  };
}

function prepare(
  entries: readonly ArchiveEntryInput[],
  options: ArchiveWriterLimits,
): { items: Prepared[]; bytes: number } {
  const maxEntries = options.maxEntries ?? 100_000;
  const maxPax = options.maxPaxMetadataBytes ?? 1024 * 1024;
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 0 ||
    !Number.isSafeInteger(maxPax) ||
    maxPax < 0
  )
    throw new Error("Invalid archive writer policy");
  if (entries.length > maxEntries) throw new Error("Archive entry limit exceeded");
  let previous: Uint8Array = new Uint8Array();
  let wire = 1024;
  const items: Prepared[] = [];
  for (const entry of entries) {
    validateVariant(entry);
    previous = validatePath(entry.path, previous);
    validateMetadata(entry);
    const item = prepareEntry(entry, maxPax);
    wire +=
      blockSize + padded(item.size) + (item.paxSize > 0 ? blockSize + padded(item.paxSize) : 0);
    if (wire > MAX_TRANSFER_BYTES) throw new Error("Archive size limit exceeded");
    items.push(item);
  }
  return { items, bytes: wire };
}

function* paxChunks(pax: Uint8Array[], size: number): Generator<Uint8Array> {
  if (size === 0) return;
  yield header("PaxHeader", "", "x", 0, size, 0, "");
  yield* pax;
  if (padded(size) !== size) yield new Uint8Array(padded(size) - size);
}

function* chunks(entries: readonly Prepared[]): Generator<Uint8Array> {
  for (const item of entries) {
    yield* paxChunks(item.pax, item.paxSize);
    const type = item.entry.type === "file" ? "0" : item.entry.type === "directory" ? "5" : "2";
    yield header(item.name, item.prefix, type, item.entry.mode, item.size, item.seconds, item.link);
    if (item.entry.type === "file" && item.size > 0) yield item.entry.data;
    if (padded(item.size) !== item.size) yield new Uint8Array(padded(item.size) - item.size);
  }
  yield new Uint8Array(1024);
}

/**
 * Prepares an eager in-memory v1 archive: callers pass only the file bytes their sync plan needs, and
 * the complete transfer is bounded by `MAX_TRANSFER_BYTES`. Lazy byte providers are a planned follow-up
 * that will be added without breaking this eager form. Callers provide entries already strictly ordered by
 * UTF-8 bytes. The writer enforces sync path grammar, duplicate rejection, and entry, PAX metadata, and
 * transfer limits; the node enforces symlink confinement and denied filenames. Defaults mirror the
 * reference node quotas: 100,000 entries, 1 MiB of PAX metadata per entry, and the contract transfer cap.
 * Input buffers must not be mutated from preparation until all stream iteration finishes.
 */
export function prepareArchive(
  entries: readonly ArchiveEntryInput[],
  options: ArchiveWriterLimits = {},
): {
  bytes: number;
  stream(): AsyncGenerator<Uint8Array>;
} {
  const prepared = prepare(entries, options);
  return {
    bytes: prepared.bytes,
    async *stream(): AsyncGenerator<Uint8Array> {
      for (const chunk of chunks(prepared.items)) {
        // Preserve a microtask boundary between chunks so large archives do not monopolize the consumer loop.
        yield await Promise.resolve(chunk);
      }
    },
  };
}
