import type { dlopen } from "bun:ffi";
import type { BigIntStats } from "node:fs";

import { server } from "@llamactl/core";
import { join } from "node:path";

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  realpathSync,
} from "../safe-fs.js";

export interface OmlxCheckpointFile {
  path: string;
  generation: string;
  bytes: bigint;
}

export type ReclaimOmlxCheckpointCache = (phase: "boot" | "resume", current: () => boolean) => void;

const MAX_CHECKPOINT_FILES = 128;
const MAX_CHECKPOINT_BYTES = 256n * 1024n ** 3n;
const MAX_PREFIX_FILES = 1_024;
const MAX_PREFIX_ENTRIES = 4_096;
const MAX_PREFIX_BYTES = 64n * 1024n ** 3n;
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const DARWIN_PROT_READ = 0x01;
const DARWIN_MAP_SHARED = 0x0001;
const DARWIN_MS_INVALIDATE = 0x0002;
const MAP_FAILED = 0xffff_ffff_ffff_ffffn;

// Darwin uses 64-bit addresses and size_t on both supported architectures.
// The integer ABI preserves the MAP_FAILED bit pattern through Bun FFI.
const MAPPINGS = {
  mmap: { args: ["u64", "u64", "i32", "i32", "i32", "i64"], returns: "u64" },
  msync: { args: ["u64", "u64", "i32"], returns: "i32" },
  munmap: { args: ["u64", "u64"], returns: "i32" },
} as const;

type DarwinMappings = ReturnType<typeof dlopen<typeof MAPPINGS>>["symbols"];
let darwinMappings: Promise<DarwinMappings | undefined> | undefined;

async function openDarwinMappings(): Promise<DarwinMappings | undefined> {
  try {
    const { dlopen } = await import("bun:ffi");
    return dlopen("/usr/lib/libSystem.B.dylib", MAPPINGS).symbols;
  } catch {
    return undefined;
  }
}

function invalidateCheckpoint(file: OmlxCheckpointFile, native: DarwinMappings): void {
  const fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || server.modelRunArtifactGenerationDigest(stat) !== file.generation) {
      throw new Error("oMLX checkpoint generation changed");
    }
    invalidateFilePages(fd, file.bytes, native);
  } finally {
    closeSync(fd);
  }
}

function invalidateFilePages(fd: number, bytes: bigint, native: DarwinMappings): void {
  const address = native.mmap(0n, bytes, DARWIN_PROT_READ, DARWIN_MAP_SHARED, fd, 0n);
  if (address === MAP_FAILED) throw new Error("oMLX cache file mmap failed");
  let invalidated: boolean;
  let unmapped: boolean;
  try {
    invalidated = native.msync(address, bytes, DARWIN_MS_INVALIDATE) === 0;
  } finally {
    unmapped = native.munmap(address, bytes) === 0;
  }
  if (!invalidated || !unmapped) throw new Error("oMLX cache file invalidation or unmap failed");
}

function logReclaim(
  workload: string,
  phase: "boot" | "resume" | "stop",
  result: {
    status: "completed" | "skipped" | "incomplete";
    files: number;
    bytes: number;
    reason?: string;
  },
): void {
  const event = phase === "stop" ? "omlx_prefix_cache_reclaim" : "omlx_checkpoint_cache_reclaim";
  try {
    process.stderr.write(JSON.stringify({ event, workload, phase, ...result }) + "\n");
  } catch {
    // An audit sink cannot alter the verified native transition.
  }
}

interface PrefixRoot {
  path: string;
  stat: BigIntStats;
}

type PrefixDirectory = "prefix" | "sidecars" | "files";

function prefixEntryKind(
  directory: PrefixDirectory,
  name: string,
): PrefixDirectory | "file" | undefined {
  switch (directory) {
    case "prefix":
      if (/^[a-f0-9]$/.test(name)) return "files";
      return name === "_gdn_sidecars" ? "sidecars" : undefined;
    case "sidecars":
      return /^[a-f0-9]{64}$/.test(name) ? "files" : undefined;
    case "files":
      return /^[a-f0-9]{64}\.safetensors$/.test(name) ? "file" : undefined;
  }
}

function isOwnedPrefixDirectory(stat: BigIntStats, root: PrefixRoot): boolean {
  return (
    stat.isDirectory() &&
    stat.dev === root.stat.dev &&
    stat.uid === root.stat.uid &&
    (stat.mode & 0o022n) === 0n
  );
}

function assertPrefixRoot(root: PrefixRoot): void {
  const stat = lstatSync(root.path, { bigint: true });
  if (
    !isOwnedPrefixDirectory(stat, root) ||
    stat.ino !== root.stat.ino ||
    (stat.mode & 0o077n) !== 0n
  )
    throw new Error("oMLX prefix cache directory changed");
}

function prefixFiles(root: PrefixRoot): OmlxCheckpointFile[] {
  const files: OmlxCheckpointFile[] = [];
  let entries = 0;
  let bytes = 0n;
  function record(path: string): void {
    const stat = lstatSync(path, { bigint: true });
    if (!isOwnedPrefixFile(stat, root)) return;
    bytes += stat.size;
    if (files.length === MAX_PREFIX_FILES || bytes > MAX_PREFIX_BYTES)
      throw new Error("oMLX prefix cache exceeded its file or byte bound");
    files.push({
      path,
      generation: server.modelRunArtifactGenerationDigest(stat),
      bytes: stat.size,
    });
  }
  function visit(path: string, directory: PrefixDirectory): void {
    if (!isOwnedPrefixDirectory(lstatSync(path, { bigint: true }), root)) return;
    const dir = opendirSync(path);
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        if (++entries > MAX_PREFIX_ENTRIES)
          throw new Error("oMLX prefix cache exceeded its entry bound");
        const kind = prefixEntryKind(directory, entry.name);
        if (kind === undefined) continue;
        const child = join(path, entry.name);
        if (kind === "file") {
          if (entry.isFile()) record(child);
        } else if (entry.isDirectory()) {
          visit(child, kind);
        }
      }
    } finally {
      dir.closeSync();
    }
  }
  assertPrefixRoot(root);
  visit(root.path, "prefix");
  return files;
}

function isOwnedPrefixFile(stat: BigIntStats, root: PrefixRoot): boolean {
  return (
    stat.isFile() &&
    stat.dev === root.stat.dev &&
    stat.uid === root.stat.uid &&
    stat.nlink === 1n &&
    stat.size > 0n
  );
}

function invalidatePrefixFile(
  file: OmlxCheckpointFile,
  root: PrefixRoot,
  native: DarwinMappings,
): void {
  // Unlike checkpoint paths, the canonical prefix tree needs no symlinks.
  const fd = openSync(file.path, constants.O_RDONLY | constants.O_NONBLOCK | DARWIN_O_NOFOLLOW_ANY);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (
      !isOwnedPrefixFile(stat, root) ||
      server.modelRunArtifactGenerationDigest(stat) !== file.generation
    )
      throw new Error("oMLX prefix cache file changed");
    assertPrefixRoot(root);
    invalidateFilePages(fd, file.bytes, native);
  } finally {
    closeSync(fd);
  }
}

export async function prepareOmlxPrefixReclaim(
  workload: string,
  path: string,
): Promise<(() => void) | undefined> {
  if (process.platform !== "darwin") return undefined;
  let root: PrefixRoot;
  try {
    const stat = lstatSync(path, { bigint: true });
    const uid = process.getuid?.();
    if (uid === undefined || stat.uid !== BigInt(uid)) return undefined;
    root = { path: realpathSync(path), stat };
    assertPrefixRoot(root);
  } catch {
    return undefined;
  }
  const native = await (darwinMappings ??= openDarwinMappings());
  if (native === undefined) return undefined;
  return (): void => {
    let files = 0;
    let bytes = 0;
    try {
      for (const file of prefixFiles(root)) {
        invalidatePrefixFile(file, root, native);
        files++;
        bytes += Number(file.bytes);
      }
      logReclaim(workload, "stop", { status: "completed", files, bytes });
    } catch {
      logReclaim(workload, "stop", {
        status: "incomplete",
        files,
        bytes,
        reason: "prefix-cache-unavailable",
      });
    }
  };
}

export async function prepareOmlxCheckpointReclaim(
  workload: string,
  checkpoints: readonly OmlxCheckpointFile[],
): Promise<ReclaimOmlxCheckpointCache> {
  const bounded =
    checkpoints.length > 0 &&
    checkpoints.length <= MAX_CHECKPOINT_FILES &&
    checkpoints.every(({ bytes }) => bytes > 0n) &&
    checkpoints.reduce((total, { bytes }) => total + bytes, 0n) <= MAX_CHECKPOINT_BYTES;
  const darwin = process.platform === "darwin";
  const native = darwin && bounded ? await (darwinMappings ??= openDarwinMappings()) : undefined;
  return (phase, current): void => {
    if (native === undefined) {
      const reason = !darwin
        ? "unsupported-platform"
        : !bounded
          ? "checkpoint-bounds"
          : "native-unavailable";
      logReclaim(workload, phase, { status: "skipped", files: 0, bytes: 0, reason });
      return;
    }
    let files = 0;
    let bytes = 0;
    try {
      if (!current()) {
        logReclaim(workload, phase, { status: "skipped", files, bytes, reason: "binding-changed" });
        return;
      }
      for (const file of checkpoints) {
        invalidateCheckpoint(file, native);
        files++;
        bytes += Number(file.bytes);
      }
      logReclaim(workload, phase, { status: "completed", files, bytes });
    } catch {
      logReclaim(workload, phase, {
        status: "incomplete",
        files,
        bytes,
        reason: "checkpoint-unavailable",
      });
    }
  };
}
