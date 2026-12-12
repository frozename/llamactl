import type { BigIntStats, Dirent } from "node:fs";

import {
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  type WorkspaceStorageBudget,
} from "@cell/executor";
import { dlopen, read } from "bun:ffi";
import { constants, fchmod, fchown, fstat, fsync, read as readFileBytes, write } from "node:fs";
import { opendir, statfs } from "node:fs/promises";
import { constants as os } from "node:os";
import { getuid } from "node:process";
import { getSystemErrorName, promisify } from "node:util";

import { maxBatchEntries } from "./workspace-protocol.js";

const directoryFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY;
const regularFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const freshFileFlags =
  constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY;

const stat = promisify(fstat);
const chmod = promisify(fchmod);
const chown = promisify(fchown);
const sync = promisify(fsync);
const readChunk = promisify(readFileBytes);

export type Identity = { readonly uid: number; readonly gid: number };

interface SourceDirectory {
  read(): Promise<Dirent | Buffer | null>;
  close(): Promise<void>;
}

interface WorkspaceAbi {
  readonly library: string;
  readonly errnoSymbol: string;
  readonly atCwd: number;
  readonly atRemoveDir: number;
  readonly atNoFollow: number;
  readonly linkHandle: number;
  readonly readLinkAtHandle?: boolean;
  readonly mountId?: (libc: WorkspaceLibc, fd: number) => Promise<string>;
  readonly freeSpace: (
    parentFd: number,
    parentPath: string,
  ) => Promise<{
    readonly bavail: bigint;
    readonly bsize: bigint;
    readonly ffree: bigint;
  }>;
}

// Bun's fs API does not expose dirfd-relative operations.
const calls = {
  openat: { args: ["i32", "buffer", "i32", "u32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
  mkdirat: { args: ["i32", "buffer", "u32"], returns: "i32" },
  unlinkat: { args: ["i32", "buffer", "i32"], returns: "i32" },
  renameat: { args: ["i32", "buffer", "i32", "buffer"], returns: "i32" },
  symlinkat: { args: ["buffer", "i32", "buffer"], returns: "i32" },
  readlinkat: { args: ["i32", "buffer", "buffer", "u64"], returns: "i64" },
  fchownat: { args: ["i32", "buffer", "u32", "u32", "i32"], returns: "i32" },
  utimensat: { args: ["i32", "buffer", "buffer", "i32"], returns: "i32" },
  fchdir: { args: ["i32"], returns: "i32" },
} as const;

type WorkspaceLibc = ReturnType<typeof dlopen<typeof calls>>["symbols"] & { errno(): number };

function openLibc(abi: WorkspaceAbi): WorkspaceLibc {
  const { symbols } = dlopen(abi.library, calls);
  const addresses = dlopen(abi.library, {
    [abi.errnoSymbol]: { args: [], returns: "ptr" },
  }).symbols;
  const location = addresses[abi.errnoSymbol];
  if (location === undefined) throw new SyncUnavailable("filesystem errno symbol unavailable");
  return {
    ...symbols,
    errno: (): number => {
      const ptr = location();
      if (ptr === null) throw new SyncUnavailable("filesystem errno unavailable");
      return read.i32(ptr);
    },
  };
}

export function linuxWorkspaceFilesystem(): WorkspaceFilesystem {
  return new WorkspaceFilesystem({
    library: "libc.so.6",
    errnoSymbol: "__errno_location",
    atCwd: -100,
    atRemoveDir: 0x200,
    atNoFollow: 0x100,
    linkHandle: 0x200000 | constants.O_NOFOLLOW, // O_PATH
    readLinkAtHandle: true,
    mountId: linuxMountId,
    // The procfd refers to the already-open, no-follow staging parent.
    freeSpace: async (parentFd) =>
      await statfs(`/proc/self/fd/${String(parentFd)}`, { bigint: true }),
  });
}

async function linuxMountId(libc: WorkspaceLibc, fd: number): Promise<string> {
  // Device numbers cannot distinguish same-device bind mounts. Only a live
  // descriptor number enters this kernel-owned path, never a workspace name.
  const path = Buffer.from(`/proc/self/fdinfo/${String(fd)}\0`);
  const info = libc.openat(-100, path, regularFlags, 0);
  if (info < 0) filesystemFailure(libc.errno());
  try {
    const header = Buffer.alloc(256);
    const { bytesRead } = await readChunk(info, header, 0, header.length, null);
    const id = /^mnt_id:[ \t]*(\d+)\n/m.exec(header.toString("utf8", 0, bytesRead))?.[1];
    if (id === undefined) throw new SyncUnavailable("workspace mount ID unavailable");
    return id;
  } finally {
    libc.close(info);
  }
}

function component(name: string | Buffer): Buffer {
  const text = typeof name === "string" ? name : name.toString("latin1");
  if (text === "" || text === "." || text === ".." || text.includes("/") || text.includes("\0"))
    throw new SyncReject();
  return typeof name === "string" ? Buffer.from(name + "\0") : Buffer.concat([name, Buffer.of(0)]);
}

export function filesystemFailure(code: number): never {
  if (code === os.errno.ENOTDIR || code === os.errno.ELOOP || code === os.errno.ENOTEMPTY)
    throw new SyncReject();
  throw new SyncUnavailable(`workspace filesystem: ${getSystemErrorName(-code)}`);
}

interface OpenWorkspace {
  readonly parentFd: number;
  readonly workspaceFd: number;
  readonly parentPath: string;
}

export class WorkspaceFilesystem {
  private readonly native: ReturnType<typeof openLibc>;
  private readonly abi: WorkspaceAbi;

  constructor(abi: WorkspaceAbi) {
    this.abi = abi;
    this.native = openLibc(abi);
  }

  closeFd(fd: number): void {
    this.native.close(fd);
  }

  childDirectory(parentFd: number, name: string | Buffer): number | undefined {
    const childFd = this.native.openat(parentFd, component(name), directoryFlags, 0);
    if (childFd >= 0) return childFd;
    const code = this.native.errno();
    if (code !== os.errno.ENOENT) filesystemFailure(code);
    return undefined;
  }

  private openLeaf(parentFd: number, name: string, flags: number): number {
    const fd = this.native.openat(parentFd, component(name), flags, 0);
    if (fd < 0) filesystemFailure(this.native.errno());
    return fd;
  }

  openEntry(parentFd: number, name: string): number {
    // O_NONBLOCK also keeps the portable Darwin test ABI from blocking on FIFOs.
    return this.openLeaf(parentFd, name, constants.O_NONBLOCK | this.abi.linkHandle);
  }

  openRegular(parentFd: number, name: string): number {
    return this.openLeaf(parentFd, name, regularFlags);
  }

  async entryStat(fd: number): Promise<BigIntStats> {
    return await stat(fd, { bigint: true });
  }

  async mountId(fd: number): Promise<string | undefined> {
    return await this.abi.mountId?.(this.native, fd);
  }

  readLink(fd: number, parentFd: number, name: string): Buffer | undefined {
    const atHandle = this.abi.readLinkAtHandle === true;
    const buffer = Buffer.alloc(4096);
    const count = Number(
      this.native.readlinkat(
        atHandle ? fd : parentFd,
        atHandle ? Buffer.from("\0") : component(name),
        buffer,
        BigInt(buffer.length),
      ),
    );
    if (count < 0) filesystemFailure(this.native.errno());
    return count === buffer.length ? undefined : buffer.subarray(0, count);
  }

  private requiredDirectory(parentFd: number, name: string): number {
    const childFd = this.childDirectory(parentFd, name);
    if (childFd === undefined) throw new SyncReject();
    return childFd;
  }

  pathParent(rootFd: number, parts: readonly string[]): number {
    let parentFd = this.native.openat(rootFd, Buffer.from(".\0"), directoryFlags, 0);
    if (parentFd < 0) filesystemFailure(this.native.errno());
    try {
      for (const name of parts) {
        const nextFd = this.childDirectory(parentFd, name);
        this.closeFd(parentFd);
        if (nextFd === undefined) return -1;
        parentFd = nextFd;
      }
      return parentFd;
    } catch (error) {
      this.closeFd(parentFd);
      throw error;
    }
  }

  openParent(path: string): number {
    if (!path.startsWith("/")) throw new SyncReject();
    const rootFd = this.native.openat(this.abi.atCwd, Buffer.from("/\0"), directoryFlags, 0);
    if (rootFd < 0) filesystemFailure(this.native.errno());
    try {
      const parentFd = this.pathParent(rootFd, path.slice(1).split("/"));
      if (parentFd < 0) throw new SyncReject();
      return parentFd;
    } finally {
      this.closeFd(rootFd);
    }
  }

  openWorkspace(path: string): OpenWorkspace {
    const separator = path.lastIndexOf("/");
    const parentPath = path.slice(0, separator);
    const parentFd = this.openParent(parentPath);
    try {
      const workspaceFd = this.requiredDirectory(parentFd, path.slice(separator + 1));
      return { parentFd, workspaceFd, parentPath };
    } catch (error) {
      this.closeFd(parentFd);
      throw error;
    }
  }

  async preflight(
    { parentFd, workspaceFd, parentPath }: OpenWorkspace,
    budget: WorkspaceStorageBudget,
  ): Promise<void> {
    const [parent, workspace, free] = await Promise.all([
      stat(parentFd),
      stat(workspaceFd),
      this.abi.freeSpace(parentFd, parentPath),
    ]);
    if (parent.dev !== workspace.dev) filesystemFailure(os.errno.EXDEV);
    // Reserve the batch and the stage directory as well as the incoming entries.
    if (BigInt(budget.bytes) > free.bavail * free.bsize || BigInt(budget.entries + 2) > free.ffree)
      throw new SyncQuota();
  }

  async workspaceOwner(workspaceFd: number): Promise<Identity> {
    const { uid, gid } = await stat(workspaceFd);
    return { uid, gid };
  }

  async assertSameDevice(parentFd: number, childFd: number): Promise<void> {
    const [parent, child] = await Promise.all([stat(parentFd), stat(childFd)]);
    if (parent.dev !== child.dev) throw new SyncReject();
  }

  mkdirIn(parentFd: number, name: string, allowExisting = false): void {
    if (this.native.mkdirat(parentFd, component(name), 0o700) === 0) return;
    const code = this.native.errno();
    if (!allowExisting || code !== os.errno.EEXIST) filesystemFailure(code);
  }

  private async checkedStage(parentFd: number): Promise<number | undefined> {
    const stageFd = this.childDirectory(parentFd, ".stage");
    if (stageFd === undefined) return undefined;
    try {
      const [info, parent] = await Promise.all([stat(stageFd), stat(parentFd)]);
      if (info.uid !== getuid?.() || (info.mode & 0o777) !== 0o700) throw new SyncReject();
      if (info.dev !== parent.dev) filesystemFailure(os.errno.EXDEV);
      return stageFd;
    } catch (error) {
      this.closeFd(stageFd);
      throw error;
    }
  }

  async markerStage(parentFd: number): Promise<number> {
    this.mkdirIn(parentFd, ".stage", true);
    const stageFd = await this.checkedStage(parentFd);
    if (stageFd === undefined) throw new SyncUnavailable("workspace stage disappeared");
    return stageFd;
  }

  async openStage(parentFd: number, key: string): Promise<number> {
    this.mkdirIn(parentFd, ".stage", true);
    const stageFd = await this.checkedStage(parentFd);
    if (stageFd === undefined) throw new SyncUnavailable("workspace stage disappeared");
    try {
      await this.sweepBatch(stageFd, key);
      this.mkdirIn(stageFd, key);
      return stageFd;
    } catch (error) {
      this.closeFd(stageFd);
      throw error;
    }
  }

  private openPublishMarker(stageFd: number, key: string): number | undefined {
    const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY;
    const fd = this.native.openat(stageFd, component(`${key}.publish`), flags, 0);
    if (fd >= 0) return fd;
    const code = this.native.errno();
    if (code !== os.errno.ENOENT) filesystemFailure(code);
    return undefined;
  }

  private async checkPublishMarker(fd: number): Promise<void> {
    const entry = await stat(fd);
    if (!entry.isFile() || entry.nlink !== 1 || entry.uid !== getuid?.()) throw new SyncReject();
  }

  async markPublish(stageFd: number, parentFd: number, key: string): Promise<void> {
    const created = this.native.openat(stageFd, component(`${key}.publish`), freshFileFlags, 0o600);
    if (created < 0 && this.native.errno() !== os.errno.EEXIST)
      filesystemFailure(this.native.errno());
    const fd = created >= 0 ? created : this.openPublishMarker(stageFd, key);
    if (fd === undefined) throw new SyncUnavailable("workspace publish marker disappeared");
    try {
      if (created >= 0) await chmod(fd, 0o600);
      await this.checkPublishMarker(fd);
      await sync(fd);
      await sync(stageFd);
      // A newly created .stage must survive a crash too.
      await sync(parentFd);
    } finally {
      this.closeFd(fd);
    }
  }

  async clearPublishMarker(stageFd: number, key: string): Promise<void> {
    const fd = this.openPublishMarker(stageFd, key);
    if (fd === undefined) return;
    try {
      await this.checkPublishMarker(fd);
      this.removeEntry(stageFd, `${key}.publish`);
      await sync(stageFd);
    } finally {
      this.closeFd(fd);
    }
  }

  async publishMarker(parentFd: number, key: string, clear: boolean): Promise<boolean> {
    const stageFd = await this.checkedStage(parentFd);
    if (stageFd === undefined) return false;
    try {
      if (clear) {
        await this.clearPublishMarker(stageFd, key);
        return false;
      }
      const fd = this.openPublishMarker(stageFd, key);
      if (fd === undefined) return false;
      try {
        await this.checkPublishMarker(fd);
        return true;
      } finally {
        this.closeFd(fd);
      }
    } finally {
      this.closeFd(stageFd);
    }
  }

  openBatch(stageFd: number, key: string): number {
    return this.requiredDirectory(stageFd, key);
  }

  async sweepStage(parentFd: number, key: string): Promise<void> {
    const stageFd = await this.checkedStage(parentFd);
    if (stageFd === undefined) return;
    try {
      await this.sweepBatch(stageFd, key);
      await this.syncDirectory(stageFd);
    } finally {
      this.closeFd(stageFd);
    }
  }

  enterDirectory(dirFd: number): void {
    if (this.native.fchdir(dirFd) !== 0) filesystemFailure(this.native.errno());
  }

  async openSourceDirectory(dirFd: number): Promise<SourceDirectory> {
    this.enterDirectory(dirFd);
    return await opendir(".", { encoding: "buffer" as BufferEncoding, bufferSize: 1 });
  }

  async sweepBatch(stageFd: number, key: string): Promise<void> {
    const batchFd = this.childDirectory(stageFd, key);
    if (batchFd === undefined) return;
    try {
      this.enterDirectory(batchFd);
      // Only flat helper-owned entries can be removed. Never descend into residue.
      const entries = await opendir(".");
      const names: string[] = [];
      for await (const entry of entries) {
        if (names.length === maxBatchEntries)
          throw new SyncUnavailable("workspace stage exceeds entry cap");
        names.push(entry.name);
      }
      for (const name of names) this.removeEntry(batchFd, name);
    } finally {
      this.closeFd(batchFd);
      this.enterDirectory(stageFd);
    }
    this.removeEntry(stageFd, key);
  }

  async syncFile(fd: number): Promise<void> {
    await sync(fd);
  }

  async syncDirectory(fd: number): Promise<void> {
    await sync(fd);
  }

  moveEntry(fromFd: number, key: string, toFd: number, name: string): void {
    if (this.native.renameat(fromFd, component(key), toFd, component(name)) !== 0)
      filesystemFailure(this.native.errno());
  }

  removeEntry(parentFd: number, name: string | Buffer, allowNonEmpty = false): boolean {
    const path = component(name);
    if (this.native.unlinkat(parentFd, path, 0) === 0) return true;
    const code = this.native.errno();
    if (code === os.errno.ENOENT) return true;
    if (code !== os.errno.EISDIR && code !== os.errno.EPERM) filesystemFailure(code);
    if (this.native.unlinkat(parentFd, path, this.abi.atRemoveDir) !== 0) {
      const directoryError = this.native.errno();
      if (allowNonEmpty && directoryError === os.errno.ENOTEMPTY) return false;
      filesystemFailure(directoryError === os.errno.ENOTDIR ? code : directoryError);
    }
    return true;
  }

  setTimestamp(parentFd: number, name: string, ms: number): void {
    const sec = BigInt(Math.floor(ms / 1000));
    const ns = BigInt(ms % 1000) * 1_000_000n;
    const times = new BigInt64Array([sec, ns, sec, ns]);
    if (this.native.utimensat(parentFd, component(name), times, this.abi.atNoFollow) !== 0)
      filesystemFailure(this.native.errno());
  }

  async directoryMode(dirFd: number, mode: number): Promise<void> {
    await chmod(dirFd, mode);
  }

  async stageDirectory(parentFd: number, name: string, owner: Identity): Promise<void> {
    this.mkdirIn(parentFd, name);
    const dirFd = this.requiredDirectory(parentFd, name);
    try {
      await chown(dirFd, owner.uid, owner.gid);
    } finally {
      this.closeFd(dirFd);
    }
  }

  stageLink(parentFd: number, name: string, link: string, owner: Identity): void {
    const path = component(name);
    if (link.includes("\0")) throw new SyncReject();
    if (this.native.symlinkat(Buffer.from(link + "\0"), parentFd, path) !== 0)
      filesystemFailure(this.native.errno());
    if (this.native.fchownat(parentFd, path, owner.uid, owner.gid, this.abi.atNoFollow) !== 0)
      filesystemFailure(this.native.errno());
  }

  async stageFile(
    parentFd: number,
    name: string,
    mode: number,
    owner: Identity,
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    const fileFd = this.native.openat(parentFd, component(name), freshFileFlags, 0o600);
    if (fileFd < 0) filesystemFailure(this.native.errno());
    try {
      for await (const chunk of chunks) {
        let offset = 0;
        while (offset < chunk.byteLength) {
          offset += await writeChunk(fileFd, chunk.subarray(offset));
        }
      }
      await chown(fileFd, owner.uid, owner.gid);
      await chmod(fileFd, mode);
      await this.syncFile(fileFd);
    } finally {
      this.closeFd(fileFd);
    }
  }
}

function writeChunk(fileFd: number, value: Uint8Array): Promise<number> {
  return new Promise((resolve, reject) => {
    write(fileFd, value, 0, value.byteLength, null, (error, count) => {
      if (error === null) resolve(count);
      else reject(error);
    });
  });
}
