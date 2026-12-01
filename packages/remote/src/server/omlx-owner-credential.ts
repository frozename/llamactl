import { createHash } from "node:crypto";

import { closeSync, openSync, readSync } from "../safe-fs.js";

const MAX_PROCESS_ENV_BYTES = 1024 * 1024;
const apiKeyPrefix = Buffer.from("OMLX_API_KEY=");

function findKey(bytes: Buffer, offset: number, end: number): string | undefined {
  let result: string | undefined;
  while (offset < end) {
    const next = bytes.indexOf(0, offset);
    if (next < 0 || next >= end) return undefined;
    if (
      next - offset >= apiKeyPrefix.length &&
      bytes.subarray(offset, offset + apiKeyPrefix.length).equals(apiKeyPrefix)
    ) {
      const value = bytes.toString("latin1", offset + apiKeyPrefix.length, next);
      if (result !== undefined || !/^[0-9a-f]{64}$/.test(value)) return undefined;
      result = value;
    }
    offset = next + 1;
  }
  return result;
}

function readLinuxKey(pid: number, bytes: Buffer): string | undefined {
  const fd = openSync(`/proc/${String(pid)}/environ`, "r");
  try {
    for (let offset = 0; offset < bytes.length; ) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) return findKey(bytes, 0, offset);
      offset += count;
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

async function readDarwinKey(pid: number, bytes: Buffer): Promise<string | undefined> {
  const { dlopen, ptr } = await import("bun:ffi");
  const lib = dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
  });
  try {
    // CTL_KERN / KERN_PROCARGS2 yields argc, executable path, padding, argv, env.
    const mib = new Int32Array([1, 49, pid]);
    const size = new BigUint64Array([BigInt(bytes.length)]);
    const result = lib.symbols.sysctl(ptr(mib), mib.length, ptr(bytes), ptr(size), null, 0n);
    const end = Number(size[0]);
    if (result !== 0 || end < 5 || end >= bytes.length) return undefined;
    const argc = bytes.readInt32LE(0);
    const executableEnd = bytes.indexOf(0, 4);
    if (argc < 1 || argc >= end || executableEnd < 4 || executableEnd >= end) return undefined;
    let offset = executableEnd + 1;
    while (offset < end && bytes[offset] === 0) offset++;
    for (let i = 0; i < argc; i++) {
      const next = bytes.indexOf(0, offset);
      if (next < 0 || next >= end) return undefined;
      offset = next + 1;
    }
    return findKey(bytes, offset, end);
  } finally {
    lib.close();
  }
}

export const omlxCredentialDigest = (key: string): string =>
  createHash("sha256").update(key).digest("hex");

export async function recoverOmlxOwnerCredential(
  pid: number,
  digest: string,
  current: () => boolean,
): Promise<string | undefined> {
  const bytes = Buffer.alloc(MAX_PROCESS_ENV_BYTES);
  try {
    if (!Number.isInteger(pid) || pid <= 1 || pid > 2_147_483_647 || !current()) return undefined;
    const key =
      process.platform === "darwin"
        ? await readDarwinKey(pid, bytes)
        : process.platform === "linux"
          ? readLinuxKey(pid, bytes)
          : undefined;
    return key !== undefined && omlxCredentialDigest(key) === digest && current() ? key : undefined;
  } catch {
    return undefined;
  } finally {
    bytes.fill(0);
  }
}
