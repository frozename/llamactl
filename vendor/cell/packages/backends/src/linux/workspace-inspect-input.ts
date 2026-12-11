import type { ManifestEntry } from "@cell/contract";

import { SyncPlanResponseSchema } from "@cell/contract";
import { SyncQuota, SyncReject } from "@cell/executor";

import { maxBatchEntries, maxHeaderBytes } from "./workspace-protocol.js";

type WantedFile = Pick<ManifestEntry, "path" | "size">;

export function encodeWantedFiles(wanted: readonly WantedFile[]): Uint8Array {
  if (wanted.length > maxBatchEntries) throw new SyncQuota();
  const chunks: Buffer[] = [Buffer.from("[")];
  let bytes = 2;
  for (const { path, size } of wanted) {
    if (path.length > maxHeaderBytes - bytes) throw new SyncQuota();
    const chunk = Buffer.from(`${chunks.length === 1 ? "" : ","}${JSON.stringify({ path, size })}`);
    bytes += chunk.length;
    if (bytes > maxHeaderBytes) throw new SyncQuota();
    chunks.push(chunk);
  }
  chunks.push(Buffer.from("]"));
  return Buffer.concat(chunks, bytes);
}

async function readHeader(): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of Bun.stdin.stream()) {
    bytes += chunk.byteLength;
    if (bytes > maxHeaderBytes) throw new SyncQuota();
    chunks.push(chunk);
  }
  return bytes === 0 ? undefined : Buffer.concat(chunks, bytes);
}

function wantedFile(value: unknown): WantedFile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SyncReject();
  const { path, size } = value as Record<string, unknown>;
  if (
    Object.keys(value).length !== 2 ||
    typeof path !== "string" ||
    !SyncPlanResponseSchema.shape.remove.safeParse([path]).success ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0
  )
    throw new SyncReject();
  return { path, size };
}

export async function readWantedFiles(): Promise<ReadonlyMap<string, number> | undefined> {
  const header = await readHeader();
  if (header === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(header));
  } catch {
    throw new SyncReject();
  }
  if (!Array.isArray(value)) throw new SyncReject();
  if (value.length > maxBatchEntries) throw new SyncQuota();
  const files = new Map<string, number>();
  for (const row of value as unknown[]) {
    const { path, size } = wantedFile(row);
    if (files.has(path)) throw new SyncReject();
    files.set(path, size);
  }
  return files;
}
