import {
  type ManifestEntry,
  ManifestEntrySchema,
  parseWorkspaceInspection,
  SyncPlanResponseSchema,
} from "@cell/contract";

import { SyncReject } from "./sync-errors.js";

export type InspectedEntry =
  | { path: string; type: "file"; size: number; mtimeNs: bigint; mode: number; sha256: string }
  | { path: string; type: "directory"; mtimeNs: bigint; mode: number }
  | { path: string; type: "symlink"; mtimeNs: bigint; link: string }
  | { path: string; type: "other" };

function validPath(path: unknown): path is string {
  return SyncPlanResponseSchema.safeParse({ planId: "inspection", need: [], remove: [path] })
    .success;
}

function validShape(value: unknown): value is InspectedEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (!validPath(entry["path"])) return false;
  const keys = Object.keys(entry).sort().join(",");
  if (entry["type"] === "other") return keys === "path,type";
  if (typeof entry["mtimeNs"] !== "bigint") return false;
  if (entry["type"] === "symlink")
    return keys === "link,mtimeNs,path,type" && typeof entry["link"] === "string";
  if (typeof entry["mode"] !== "number" || !Number.isSafeInteger(entry["mode"])) return false;
  if (entry["type"] === "directory") return keys === "mode,mtimeNs,path,type";
  return (
    entry["type"] === "file" &&
    keys === "mode,mtimeNs,path,sha256,size,type" &&
    typeof entry["size"] === "number" &&
    Number.isSafeInteger(entry["size"]) &&
    entry["size"] >= 0 &&
    typeof entry["sha256"] === "string" &&
    /^[0-9a-f]{64}$/.test(entry["sha256"])
  );
}

function convert(entry: InspectedEntry): ManifestEntry | undefined {
  if (entry.type === "other") return undefined;
  // Section 4.2 compares retained metadata; inherited directory setgid is tolerated.
  if (entry.type === "file" && (entry.mode & 0o7000) !== 0) return undefined;
  if (entry.type === "directory" && (entry.mode & 0o5000) !== 0) return undefined;
  const ms = entry.mtimeNs / 1_000_000n;
  const safe = entry.mtimeNs >= 0n && ms <= BigInt(Number.MAX_SAFE_INTEGER);
  if (entry.type === "file" && !safe) return undefined;
  const mtime = safe ? Number(ms) : 0;
  if (entry.type === "file")
    return {
      path: entry.path,
      type: entry.type,
      size: entry.size,
      mtime,
      mode: entry.mode & 0o777,
      sha256: entry.sha256,
    };
  if (entry.type === "directory")
    return { path: entry.path, type: entry.type, size: 0, mtime, mode: entry.mode & 0o777 };
  const link: ManifestEntry = {
    path: entry.path,
    type: entry.type,
    size: 0,
    mtime,
    mode: 0,
    link: entry.link,
  };
  return ManifestEntrySchema.safeParse(link).success ? link : undefined;
}

function validateStaleParents(entries: readonly ManifestEntry[], stale: readonly string[]): void {
  const directories = new Set(
    entries.filter((entry) => entry.type === "directory").map((entry) => entry.path),
  );
  for (const path of stale) {
    const slash = path.lastIndexOf("/");
    if (slash !== -1 && !directories.has(path.slice(0, slash))) throw new SyncReject();
  }
}

export function classifyInspection(raw: readonly InspectedEntry[]): {
  entries: ManifestEntry[];
  stale: string[];
} {
  if (!Array.isArray(raw)) throw new SyncReject();
  let entries: ManifestEntry[] = [];
  const stale: string[] = [];
  const paths = new Set<string>();
  for (const entry of raw) {
    if (!validShape(entry) || paths.has(entry.path)) throw new SyncReject();
    paths.add(entry.path);
    const converted = convert(entry);
    if (converted === undefined) stale.push(entry.path);
    else entries.push(converted);
  }
  if (parseWorkspaceInspection(entries) === undefined) {
    stale.push(...entries.filter((entry) => entry.type === "symlink").map((entry) => entry.path));
    entries = entries.filter((entry) => entry.type !== "symlink");
  }
  if (parseWorkspaceInspection(entries) === undefined) throw new SyncReject();
  validateStaleParents(entries, stale);
  stale.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (!SyncPlanResponseSchema.safeParse({ planId: "inspection", need: [], remove: stale }).success)
    throw new SyncReject();
  return { entries, stale };
}
