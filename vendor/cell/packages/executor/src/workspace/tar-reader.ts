import type { ArchiveEntry, ArchiveReader } from "./sync-types.js";

import { SyncLeaseInvalid, SyncQuota, SyncReject } from "./sync-errors.js";
import {
  decimal,
  field,
  octal,
  pathName,
  pax,
  rejectMalformedTar,
  validateHeader,
  validateTimestamp,
} from "./tar-fields.js";
import { tarBlockBytes, TarStream } from "./tar-stream.js";
import { maxArchiveEntries, maxEntryPayloadBytes, maxPaxMetadataBytes } from "./transfer-limits.js";

async function readBlockAlignedPayload(stream: TarStream, size: number): Promise<Uint8Array> {
  const data = await stream.take(size);
  const padding = (tarBlockBytes - (size % tarBlockBytes)) % tarBlockBytes;
  if (padding !== 0) await stream.take(padding);
  return data;
}

function entryType(block: Uint8Array): "file" | "directory" | "symlink" {
  const kind = block[156];
  if (kind === 0 || kind === 48) return "file";
  if (kind === 53) return "directory";
  if (kind === 50) return "symlink";
  return rejectMalformedTar();
}

function entry(
  block: Uint8Array,
  attributes: Map<string, string>,
  type: "file" | "directory" | "symlink",
  data: Uint8Array,
): ArchiveEntry {
  const prefix = field(block, 345, 155);
  const name = field(block, 0, 100);
  const path = pathName(
    attributes.get("path") ?? (prefix ? `${prefix}/${name}` : name),
    type === "directory",
  );
  const mode = octal(block, 100, 8);
  if (mode > 0o777) rejectMalformedTar();
  const mtime = validateTimestamp(attributes.get("mtime") ?? String(octal(block, 136, 12)));
  const result: ArchiveEntry = { path, type, size: data.length, mtime, mode, data, sparse: false };
  if (type === "symlink") result.link = attributes.get("linkpath") ?? field(block, 157, 100);
  return result;
}

class Parser {
  private readonly entries: ArchiveEntry[] = [];
  private readonly seen = new Set<string>();
  private localPaxAttributes: Map<string, string> | undefined;
  private readonly globalPaxAttributes = new Map<string, string>();
  private expanded = 0;

  private readonly stream: TarStream;

  constructor(stream: TarStream) {
    this.stream = stream;
  }

  async read(): Promise<ArchiveEntry[]> {
    for (;;) {
      const block = await this.stream.take(tarBlockBytes);
      if (block.every((byte) => byte === 0)) {
        await this.readArchiveEnd();
        return this.entries;
      }
      await this.processHeaderBlock(block);
    }
  }

  private async readArchiveEnd(): Promise<void> {
    if (this.localPaxAttributes !== undefined) rejectMalformedTar();
    const second = await this.stream.take(tarBlockBytes);
    if (second.some((byte) => byte !== 0)) rejectMalformedTar();
    await this.stream.readTrailingZeroBlocks();
  }

  private async readPaxAttributes(global: boolean, size: number): Promise<void> {
    if (this.localPaxAttributes !== undefined) rejectMalformedTar();
    if (size > maxPaxMetadataBytes) throw new SyncQuota();
    const values = pax(await readBlockAlignedPayload(this.stream, size));
    if (global) {
      for (const [key, value] of values) {
        if (value === "") this.globalPaxAttributes.delete(key);
        else this.globalPaxAttributes.set(key, value);
      }
    } else {
      this.localPaxAttributes = values;
    }
  }

  private async processHeaderBlock(block: Uint8Array): Promise<void> {
    validateHeader(block);
    const rawSize = octal(block, 124, 12);
    if (block[156] === 120 || block[156] === 103) {
      await this.readPaxAttributes(block[156] === 103, rawSize);
      return;
    }
    const type = entryType(block);
    if (this.entries.length >= maxArchiveEntries) throw new SyncQuota();
    const effective = new Map(this.globalPaxAttributes);
    for (const [key, value] of this.localPaxAttributes ?? []) {
      if (value === "") effective.delete(key);
      else effective.set(key, value);
    }
    const sizeOverride = effective.get("size");
    const size = sizeOverride === undefined ? rawSize : decimal(sizeOverride);
    this.expanded += size;
    if (this.expanded > maxEntryPayloadBytes) throw new SyncQuota();
    if (type !== "file" && size !== 0) rejectMalformedTar();
    const parsed = entry(block, effective, type, await readBlockAlignedPayload(this.stream, size));
    if (this.seen.has(parsed.path)) rejectMalformedTar();
    this.seen.add(parsed.path);
    this.entries.push(parsed);
    this.localPaxAttributes = undefined;
  }
}

/** Reads one archive once, buffering the decoded entries for WorkspaceSync. */
export class TarArchiveReader implements ArchiveReader {
  private source: AsyncIterable<Uint8Array> | undefined;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.source = source;
  }

  async read(signal?: AbortSignal): Promise<{ bytes: number; entries: ArchiveEntry[] }> {
    const source = this.source;
    this.source = undefined;
    let stream: TarStream | undefined;
    try {
      if (source === undefined) rejectMalformedTar();
      stream = new TarStream(source, signal);
      const entries = await new Parser(stream).read();
      signal?.throwIfAborted();
      return { bytes: stream.bytes, entries };
    } catch (error) {
      if (signal?.aborted === true) throw new SyncLeaseInvalid();
      if (error instanceof SyncQuota || error instanceof SyncReject) throw error;
      return rejectMalformedTar();
    } finally {
      stream?.close();
    }
  }
}
