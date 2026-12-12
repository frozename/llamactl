import type { InspectedEntry } from "@cell/executor";

import { SyncPlanResponseSchema } from "@cell/contract";
import { SyncLeaseInvalid, SyncQuota, SyncReject, SyncUnavailable } from "@cell/executor";

import type { CommandRequest, CommandResult } from "./process.js";

import { checkWorkspaceLease } from "./workspace-helper-process.js";
import { batchExit, maxBatchEntries } from "./workspace-protocol.js";

const outputMaxBytes = 32 * 1024 * 1024;

function validPath(path: unknown): path is string {
  return SyncPlanResponseSchema.shape.remove.safeParse([path]).success;
}

function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function file(
  row: Record<string, unknown>,
  keys: string,
  path: string,
  mode: number,
  mtimeNs: bigint,
): InspectedEntry {
  const { size, sha256 } = row;
  if (
    row["type"] !== "file" ||
    keys !== "mode,mtimeNs,path,sha256,size,type" ||
    !integer(size) ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(sha256)
  )
    throw new SyncReject();
  return { path, type: "file", mode, mtimeNs, size, sha256 };
}

function entry(value: unknown): InspectedEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SyncReject();
  const row = value as Record<string, unknown>;
  const { path, type, mode, link } = row;
  if (!validPath(path)) throw new SyncReject();
  const keys = Object.keys(row).sort().join(",");
  if (type === "other" && keys === "path,type") return { path, type };
  const ns = row["mtimeNs"];
  if (typeof ns !== "string" || !/^(?:0|-?[1-9][0-9]{0,27})$/.test(ns)) throw new SyncReject();
  const mtimeNs = BigInt(ns);
  if (type === "symlink" && keys === "link,mtimeNs,path,type" && typeof link === "string")
    return { path, type, link, mtimeNs };
  if (!integer(mode, 0o7777)) throw new SyncReject();
  if (type === "directory" && keys === "mode,mtimeNs,path,type")
    return { path, type, mode, mtimeNs };
  return file(row, keys, path, mode, mtimeNs);
}

function parseInspection(bytes: Uint8Array): InspectedEntry[] {
  const entries: InspectedEntry[] = [];
  const paths = new Set<string>();
  try {
    const output = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    for (let start = 0; start < output.length;) {
      const end = output.indexOf("\n", start);
      if (end === -1 || entries.length === maxBatchEntries) throw new SyncReject();
      const inspected = entry(JSON.parse(output.slice(start, end)));
      if (paths.has(inspected.path)) throw new SyncReject();
      paths.add(inspected.path);
      entries.push(inspected);
      start = end + 1;
    }
  } catch {
    throw new SyncReject();
  }
  return entries;
}

function inspectResult(result: CommandResult): InspectedEntry[] {
  if (result.outputLimitReached) throw new SyncQuota();
  if (result.timedOut) throw new SyncUnavailable("Linux workspace inspection timed out");
  if (result.code === batchExit.reject) throw new SyncReject();
  if (result.code === batchExit.quota) throw new SyncQuota();
  if (result.code === batchExit.cancelled) throw new SyncLeaseInvalid();
  if (result.code !== 0) throw new SyncUnavailable("Linux workspace inspection failed");
  return parseInspection(result.stdout);
}

export async function runWorkspaceInspection(
  request: CommandRequest,
  run: (request: CommandRequest) => Promise<CommandResult>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<InspectedEntry[]> {
  const result = await run({ ...request, timeoutMs, outputMaxBytes, signal }).catch(
    (cause: unknown) => {
      checkWorkspaceLease(signal);
      throw new SyncUnavailable("Linux workspace inspection failed", { cause });
    },
  );
  checkWorkspaceLease(signal);
  return inspectResult(result);
}
