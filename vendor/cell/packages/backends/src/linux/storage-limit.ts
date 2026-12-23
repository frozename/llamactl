import type { BigIntStats } from "node:fs";

import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";

import type { StorageLimitStatus } from "./types.js";

import { missing } from "./dependency-inputs.js";
import { safeVolumeSource, text } from "./validation.js";

export const STORAGE_ISOLATION_REQUIRED_DETAIL =
  "storage isolation required: workspace and dependency cache roots share a filesystem with the Podman storage root and no project quota is active";

export interface StorageProber {
  device(path: string): Promise<bigint>;
  projectQuotaActive(path: string): Promise<boolean>;
}

const MOUNTINFO_PATH = "/proc/self/mountinfo";
const MOUNTINFO_MAX_BYTES = 1_048_576;
const MAX_ANCESTOR_DEPTH = 64;

/** The prober only ever touches operator-configured roots and their ancestors. */
function probedPath<T, Args extends unknown[]>(
  path: string,
  operation: (path: string, ...args: Args) => T,
  ...args: Args
): T {
  if (path !== "/" && !safeVolumeSource(path))
    throw new Error("storage probe path is not a safe absolute path");
  return operation(path, ...args);
}

async function statDevice(path: string): Promise<bigint> {
  const info = await probedPath<Promise<BigIntStats>, [{ bigint: true }]>(path, stat, {
    bigint: true,
  });
  return info.dev;
}

/** A fresh install may not have created the configured root yet: inspect the nearest existing ancestor. */
async function nearestExisting<T>(path: string, inspect: (path: string) => Promise<T>): Promise<T> {
  let current = path;
  for (let depth = 0; ; depth += 1) {
    try {
      return await inspect(current);
    } catch (error) {
      if (!missing(error) || depth >= MAX_ANCESTOR_DEPTH) throw error;
      current = dirname(current);
    }
  }
}

async function device(path: string): Promise<bigint> {
  return await nearestExisting(path, statDevice);
}

async function readMountinfo(): Promise<string | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(MOUNTINFO_PATH, "r");
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  try {
    const contents = new Uint8Array(MOUNTINFO_MAX_BYTES);
    const { bytesRead } = await handle.read(contents, 0, MOUNTINFO_MAX_BYTES, null);
    if (bytesRead === MOUNTINFO_MAX_BYTES) {
      const tail = new Uint8Array(1);
      if ((await handle.read(tail, 0, 1, null)).bytesRead > 0) return undefined;
    }
    return text(contents.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

async function projectQuotaActive(path: string): Promise<boolean> {
  const mountinfo = await readMountinfo();
  if (mountinfo === undefined) return false;
  const realPath = await nearestExisting(
    path,
    async (p) => await probedPath<Promise<string>, []>(p, realpath),
  );
  return mountHasProjectQuota(mountinfo, realPath);
}

export const defaultStorageProber: StorageProber = { device, projectQuotaActive };

function unescapeMountPoint(point: string): string {
  return point.replaceAll(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

function mountCovers(point: string, path: string): boolean {
  return point === "/" ? path.startsWith("/") : path === point || path.startsWith(`${point}/`);
}

/** Project quota only bounds writes when it is enforced: prjquota/pquota, never pqnoenforce. */
function enforcedProjectQuota(options: string): boolean {
  const fields = options.split(",");
  if (fields.includes("pqnoenforce")) return false;
  return fields.some(
    (field) => field === "prjquota" || field === "pquota" || field.startsWith("prjquota="),
  );
}

interface MountinfoEntry {
  readonly point: string;
  readonly mountOptions: string;
  readonly superOptions: string;
}

function mountinfoEntry(line: string): MountinfoEntry | undefined {
  const separator = line.indexOf(" - ");
  if (separator === -1) return undefined;
  const before = line.slice(0, separator).split(" ");
  const after = line.slice(separator + 3).split(" ");
  const point = before[4];
  const mountOptions = before[5];
  const superOptions = after[2];
  if (point === undefined || mountOptions === undefined || superOptions === undefined)
    return undefined;
  return { point: unescapeMountPoint(point), mountOptions, superOptions };
}

export function mountHasProjectQuota(mountinfo: string, realPath: string): boolean {
  if (mountinfo.length > MOUNTINFO_MAX_BYTES) return false;
  let covering: MountinfoEntry | undefined;
  for (const line of mountinfo.split("\n")) {
    const parsed = mountinfoEntry(line);
    if (
      parsed !== undefined &&
      mountCovers(parsed.point, realPath) &&
      (covering === undefined || parsed.point.length > covering.point.length)
    )
      covering = parsed;
  }
  return (
    covering !== undefined &&
    (enforcedProjectQuota(covering.mountOptions) || enforcedProjectQuota(covering.superOptions))
  );
}

export async function storageLimitStatus(
  prober: StorageProber,
  roots: {
    readonly workspaceRoot: string;
    readonly cacheRoot: string;
    readonly graphRoot: string;
  },
): Promise<StorageLimitStatus> {
  const [workspaceQuota, cacheQuota] = await Promise.all([
    prober.projectQuotaActive(roots.workspaceRoot),
    prober.projectQuotaActive(roots.cacheRoot),
  ]);
  if (workspaceQuota && cacheQuota) return "enforced";
  const [workspaceDev, cacheDev, graphDev] = await Promise.all([
    prober.device(roots.workspaceRoot),
    prober.device(roots.cacheRoot),
    prober.device(roots.graphRoot),
  ]);
  return workspaceDev !== graphDev && cacheDev !== graphDev ? "separated" : "unenforced";
}
