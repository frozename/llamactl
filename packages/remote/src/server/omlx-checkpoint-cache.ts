import type { dlopen } from "bun:ffi";

import { server } from "@llamactl/core";

import { closeSync, constants, fstatSync, openSync } from "../safe-fs.js";

export interface OmlxCheckpointFile {
  path: string;
  generation: string;
  bytes: bigint;
}

export type ReclaimOmlxCheckpointCache = (phase: "boot" | "resume", current: () => boolean) => void;

const MAX_CHECKPOINT_FILES = 128;
const MAX_CHECKPOINT_BYTES = 256n * 1024n ** 3n;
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
    const address = native.mmap(0n, file.bytes, DARWIN_PROT_READ, DARWIN_MAP_SHARED, fd, 0n);
    if (address === MAP_FAILED) throw new Error("oMLX checkpoint mmap failed");
    let invalidated: boolean;
    let unmapped: boolean;
    try {
      invalidated = native.msync(address, file.bytes, DARWIN_MS_INVALIDATE) === 0;
    } finally {
      unmapped = native.munmap(address, file.bytes) === 0;
    }
    if (!invalidated || !unmapped) {
      throw new Error("oMLX checkpoint invalidation or unmap failed");
    }
  } finally {
    closeSync(fd);
  }
}

function logReclaim(
  workload: string,
  phase: "boot" | "resume",
  result: {
    status: "completed" | "skipped" | "incomplete";
    files: number;
    bytes: number;
    reason?: string;
  },
): void {
  try {
    process.stderr.write(
      JSON.stringify({ event: "omlx_checkpoint_cache_reclaim", workload, phase, ...result }) + "\n",
    );
  } catch {
    // An audit sink cannot alter the verified native transition.
  }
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
