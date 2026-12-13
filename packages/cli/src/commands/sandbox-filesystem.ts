import type { ClientFileStat, ClientFileSystem } from "@cell/sdk";
import type { BigIntStats } from "node:fs";

import { dlopen, read } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  readFileSync,
  writeFileSync,
} from "../safe-fs.js";

const darwin = process.platform === "darwin";
const linux = process.platform === "linux";
const darwinArm = darwin && process.arch === "arm64";
const closeOnExec = darwin ? 0x01000000 : 0x80000;
const directoryFlags = constants.O_NOFOLLOW | constants.O_DIRECTORY | constants.O_NONBLOCK;
const regularFlags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const statFlags = darwin
  ? 0x8000 | constants.O_SYMLINK // O_EVTONLY opens metadata without opening a data stream.
  : 0x200000 | constants.O_NOFOLLOW; // Linux O_PATH, including symlinks themselves.
const atCwd = darwin ? -2 : -100;
const removeDir = darwin ? 0x80 : 0x200;
const enoent = 2;
const linkBytes = 4096;

type Native = {
  open(parent: number, name: Buffer, flags: number, mode: number): number;
  mkdirat(parent: number, name: Buffer, mode: number): number;
  unlinkat(parent: number, name: Buffer, flags: number): number;
  readlinkat(parent: number, name: Buffer, data: Buffer, size: bigint): bigint | number;
  errno(): number;
};

function loadNative(): Native {
  if (!darwin && !linux) {
    throw new Error("Unsupported sandbox filesystem platform");
  }
  const library = darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  const errno = darwin
    ? dlopen(library, { __error: { args: [], returns: "ptr" } }).symbols.__error
    : dlopen(library, { __errno_location: { args: [], returns: "ptr" } }).symbols.__errno_location;
  const calls = dlopen(library, {
    openat: { args: ["i32", "buffer", "i32", "u32"], returns: "i32" },
    mkdirat: { args: ["i32", "buffer", "u32"], returns: "i32" },
    unlinkat: { args: ["i32", "buffer", "i32"], returns: "i32" },
    readlinkat: { args: ["i32", "buffer", "buffer", "u64"], returns: "i64" },
  }).symbols;
  // Apple's arm64 ABI puts variadic arguments on the stack after the fixed arguments.
  const armOpen = darwinArm
    ? dlopen(library, {
        openat: {
          args: ["i32", "buffer", "i32", "i32", "i32", "i32", "i32", "i32", "u32"],
          returns: "i32",
        },
      }).symbols.openat
    : undefined;
  return {
    mkdirat: calls.mkdirat,
    unlinkat: calls.unlinkat,
    readlinkat: calls.readlinkat,
    open(parent: number, name: Buffer, flags: number, mode: number): number {
      return armOpen === undefined
        ? calls.openat(parent, name, flags, mode)
        : armOpen(parent, name, flags, 0, 0, 0, 0, 0, mode);
    },
    errno(): number {
      const pointer = errno();
      if (pointer === null) {
        throw new Error("Cannot read filesystem error");
      }
      return read.i32(pointer, 0);
    },
  };
}

let native: ReturnType<typeof loadNative> | undefined;

function calls(): ReturnType<typeof loadNative> {
  return (native ??= loadNative());
}

class MissingPath extends Error {}

function checked(result: number, operation: string): number {
  if (result >= 0) {
    return result;
  }
  const errno = calls().errno();
  if (errno === enoent) {
    throw new MissingPath(operation);
  }
  throw new Error(`${operation} failed (errno ${String(errno)})`);
}

function parts(path: string): string[] {
  const components = path.split("/");
  if (
    components.some((name) => name === "" || name === "." || name === "..") ||
    /[\\\0\uD800-\uDFFF]/u.test(path)
  ) {
    throw new Error("Invalid sandbox filesystem path");
  }
  return components;
}

function component(name: string): Buffer {
  return Buffer.from(name + "\0");
}

function openAt(parent: number, name: string, flags: number, mode = 0): number {
  return checked(calls().open(parent, component(name), flags | closeOnExec, mode), "openat");
}

function openDirectories(parent: number, names: readonly string[]): number {
  let current = parent;
  try {
    for (const name of names) {
      const next = openAt(current, name, directoryFlags);
      closeSync(current);
      current = next;
    }
    return current;
  } catch (error) {
    closeSync(current);
    throw error;
  }
}

function openRoot(root: string): number {
  if (!posix.isAbsolute(root)) {
    throw new Error("Sandbox root must be absolute");
  }
  const names = root === "/" ? [] : parts(root.slice(1));
  return openDirectories(openAt(atCwd, "/", directoryFlags), names);
}

function withParent<T>(root: string, path: string, use: (parent: number, name: string) => T): T {
  const names = parts(path);
  const name = posix.basename(path);
  names.pop();
  const parent = openDirectories(openRoot(root), names);
  try {
    return use(parent, name);
  } finally {
    closeSync(parent);
  }
}

function withEntry<T>(parent: number, name: string, flags: number, use: (fd: number) => T): T {
  const fd = openAt(parent, name, flags);
  try {
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

function fileStat(fd: number): BigIntStats {
  return fstatSync(fd, { bigint: true });
}

function typeOf(stat: BigIntStats): ClientFileStat["type"] {
  if (stat.isFile()) {
    return "file";
  }
  if (stat.isDirectory()) {
    return "directory";
  }
  return stat.isSymbolicLink() ? "symlink" : "other";
}

function ownedMode(stat: BigIntStats, mode: number): boolean {
  return Number(stat.uid) === process.getuid?.() && Number(stat.mode & 0o7777n) === mode;
}

export function requirePrivateStateDirectory(root: string): void {
  const fd = openRoot(root);
  try {
    if (!ownedMode(fileStat(fd), 0o700)) {
      throw new Error("Sandbox state directory must belong to the caller and have mode 0700");
    }
  } finally {
    closeSync(fd);
  }
}

function sameEntry(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function readRegular(root: string, path: string, mode?: number): Uint8Array {
  return withParent(root, path, (parent, name) => {
    if (mode !== undefined && !ownedMode(fileStat(parent), 0o700)) {
      throw new Error("Unsafe sandbox state directory");
    }
    const before = withEntry(parent, name, statFlags, fileStat);
    if (!before.isFile()) {
      throw new Error("Sandbox entry is not a regular file");
    }
    return withEntry(parent, name, regularFlags, (fd) => {
      const after = fileStat(fd);
      if (
        !after.isFile() ||
        !sameEntry(before, after) ||
        (mode !== undefined && !ownedMode(after, mode))
      ) {
        throw new Error("Sandbox file changed or has unsafe permissions");
      }
      return new Uint8Array(readFileSync(fd));
    });
  });
}

export function readPrivateStateFile(root: string, name: string): Uint8Array {
  return readRegular(root, name, 0o600);
}

function readLink(parent: number, name: string): string {
  const data = Buffer.alloc(linkBytes);
  const count = checked(
    Number(calls().readlinkat(parent, component(name), data, BigInt(linkBytes))),
    "readlinkat",
  );
  if (count === data.length) {
    throw new Error("Sandbox symlink target is too long");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, count));
}

function requireVisibleDirectory(path: string, fd: number): void {
  const visible = openRoot(path);
  try {
    if (!sameEntry(fileStat(visible), fileStat(fd))) {
      throw new Error("Sandbox temporary directory was replaced");
    }
  } finally {
    closeSync(visible);
  }
}

function removeAt(parent: number, name: string, flags: number): void {
  try {
    checked(calls().unlinkat(parent, component(name), flags), "unlinkat");
  } catch (error) {
    if (!(error instanceof MissingPath)) {
      throw error;
    }
  }
}

function removeOwnedDirectory(parent: number, name: string, fd: number): void {
  try {
    const visible = withEntry(parent, name, statFlags, fileStat);
    if (sameEntry(visible, fileStat(fd))) {
      removeAt(parent, name, removeDir);
    }
  } catch (error) {
    if (!(error instanceof MissingPath)) {
      throw error;
    }
  }
}

async function usePrivateFile<T>(
  path: string,
  fd: number,
  contents: Uint8Array,
  use: (path: string) => Promise<T>,
): Promise<T> {
  const name = "known_hosts";
  const file = openAt(
    fd,
    name,
    regularFlags | constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  try {
    try {
      fchmodSync(file, 0o600);
      writeFileSync(file, contents);
    } finally {
      closeSync(file);
    }
    requireVisibleDirectory(path, fd);
    return await use(posix.join(path, name));
  } finally {
    removeAt(fd, name, 0);
  }
}

async function withPrivateFile<T>(
  root: string,
  contents: Uint8Array,
  use: (path: string) => Promise<T>,
): Promise<T> {
  const parent = openRoot(root);
  const name = "ssh-" + randomUUID();
  try {
    if (!ownedMode(fileStat(parent), 0o700)) {
      throw new Error("Unsafe sandbox state directory");
    }
    checked(calls().mkdirat(parent, component(name), 0o700), "mkdirat");
    const path = posix.join(root, name);
    const fd = openAt(parent, name, directoryFlags);
    try {
      return await usePrivateFile(path, fd, contents, use);
    } finally {
      try {
        removeOwnedDirectory(parent, name, fd);
      } finally {
        closeSync(fd);
      }
    }
  } finally {
    closeSync(parent);
  }
}

export const sandboxFileSystem: ClientFileSystem = {
  lstat: (root, path) =>
    Promise.resolve().then(() => {
      try {
        const stat = withParent(root, path, (parent, name) =>
          withEntry(parent, name, statFlags, fileStat),
        );
        return { type: typeOf(stat), mode: Number(stat.mode), mtimeMs: Number(stat.mtimeNs) / 1e6 };
      } catch (error) {
        if (error instanceof MissingPath) {
          return undefined;
        }
        throw error;
      }
    }),
  readFile: (root, path) => Promise.resolve().then(() => readRegular(root, path)),
  readlink: (root, path) => Promise.resolve().then(() => withParent(root, path, readLink)),
  withPrivateFile,
};
