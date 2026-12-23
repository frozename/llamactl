import type { InspectedEntry } from "@cell/executor";
import type { BigIntStats } from "node:fs";

import { SyncQuota, SyncReject } from "@cell/executor";
import { createHash } from "node:crypto";
import { read } from "node:fs";
import { promisify } from "node:util";

import type { WorkspaceFilesystem } from "./workspace-fs.js";

import { readWantedFiles } from "./workspace-inspect-input.js";
import { maxBatchEntries } from "./workspace-protocol.js";
import {
  decodeSourceText,
  protectedComponent,
  readSourceNames,
  type WorkspaceMount,
} from "./workspace-source.js";

interface InspectionLimits {
  readonly entries: number;
  readonly bytes: number;
}

type Identity = Pick<BigIntStats, "dev" | "ino">;
type InspectionWrite = (chunk: string) => Promise<unknown>;

const chunkBytes = 64 * 1024;
const limits: InspectionLimits = { entries: maxBatchEntries, bytes: 512 * 1024 * 1024 };
const readChunk = promisify(read);

function sameInode(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

class WorkspaceInspection {
  private readonly fs: WorkspaceFilesystem;
  private readonly root: WorkspaceMount;
  private readonly budget: InspectionLimits;
  private readonly wanted: ReadonlyMap<string, number> | undefined;
  private readonly write: InspectionWrite;
  private readonly hashes = new Map<string, string>();
  private readonly buffer = Buffer.alloc(chunkBytes);
  private readonly lines: string[] = [];
  private pendingBytes = 0;
  private entries = 0;
  private bytes = 0;

  constructor(
    fs: WorkspaceFilesystem,
    root: WorkspaceMount,
    budget: InspectionLimits,
    wanted: ReadonlyMap<string, number> | undefined,
    write: InspectionWrite,
  ) {
    this.fs = fs;
    this.root = root;
    this.budget = budget;
    this.wanted = wanted;
    this.write = write;
  }

  async walk(fd: number, prefix: string): Promise<void> {
    const names = await readSourceNames(this.fs, fd, (raw) => {
      if (++this.entries > this.budget.entries) throw new SyncQuota();
      const name = decodeSourceText(raw);
      if (name === undefined || name.includes("\\")) throw new SyncReject();
      return protectedComponent(name) ? undefined : name;
    });
    for (const name of names) await this.inspect(fd, name, prefix + name);
  }

  private async checkedStat(fd: number): Promise<BigIntStats> {
    const stat = await this.fs.entryStat(fd);
    if (stat.dev !== this.root.dev || (await this.fs.mountId(fd)) !== this.root.id)
      throw new SyncReject();
    return stat;
  }

  private async inspect(parent: number, name: string, path: string): Promise<void> {
    const handle = this.fs.openEntry(parent, name);
    let stat: BigIntStats;
    let child: number;
    try {
      stat = await this.checkedStat(handle);
      if (!stat.isDirectory()) {
        await this.emit(await this.leaf(handle, parent, name, path, stat));
        return;
      }
      child = await this.openCheckedDirectory(parent, name, stat);
    } finally {
      this.fs.closeFd(handle);
    }
    await this.directory(child, path, stat);
  }

  private async openCheckedDirectory(
    parent: number,
    name: string,
    stat: BigIntStats,
  ): Promise<number> {
    const fd = this.fs.childDirectory(parent, name);
    if (fd === undefined) throw new SyncReject();
    try {
      if (!sameInode(stat, await this.checkedStat(fd))) throw new SyncReject();
      return fd;
    } catch (error) {
      this.fs.closeFd(fd);
      throw error;
    }
  }

  private async directory(fd: number, path: string, stat: BigIntStats): Promise<void> {
    try {
      await this.emit({
        path,
        type: "directory",
        mode: Number(stat.mode & 0o7777n),
        mtimeNs: stat.mtimeNs,
      });
      // The executor marks setuid/sticky directories stale. Reporting children would orphan them.
      if ((stat.mode & 0o5000n) === 0n) await this.walk(fd, path + "/");
    } finally {
      this.fs.closeFd(fd);
    }
  }

  private async leaf(
    handle: number,
    parent: number,
    name: string,
    path: string,
    stat: BigIntStats,
  ): Promise<InspectedEntry> {
    if (stat.isFile()) return await this.file(parent, name, path, stat);
    if (stat.isSymbolicLink()) {
      const target = this.fs.readLink(handle, parent, name);
      const link = target === undefined ? undefined : decodeSourceText(target);
      if (link !== undefined) return { path, type: "symlink", mtimeNs: stat.mtimeNs, link };
    }
    return { path, type: "other" };
  }

  private async file(
    parent: number,
    name: string,
    path: string,
    stat: BigIntStats,
  ): Promise<InspectedEntry> {
    if (!this.shouldHash(path, stat.size)) return { path, type: "other" };
    const fd = this.fs.openRegular(parent, name);
    try {
      const opened = await this.checkedStat(fd);
      if (!opened.isFile() || !sameInode(stat, opened)) throw new SyncReject();
      if (!this.shouldHash(path, opened.size)) return { path, type: "other" };
      return {
        path,
        type: "file",
        size: Number(opened.size),
        mode: Number(opened.mode & 0o7777n),
        mtimeNs: opened.mtimeNs,
        sha256: await this.digest(fd, opened),
      };
    } finally {
      this.fs.closeFd(fd);
    }
  }

  private shouldHash(path: string, size: bigint): boolean {
    if (this.wanted === undefined) return true;
    const wantedSize = this.wanted.get(path);
    return wantedSize !== undefined && BigInt(wantedSize) === size;
  }

  private async digest(fd: number, stat: BigIntStats): Promise<string> {
    const inode = `${String(stat.dev)}:${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeNs)}`;
    const cached = this.hashes.get(inode);
    if (cached !== undefined) return cached;
    if (stat.size > BigInt(this.budget.bytes - this.bytes)) throw new SyncQuota();
    const hash = createHash("sha256");
    let size = 0;
    for (;;) {
      const { bytesRead } = await readChunk(fd, this.buffer, 0, this.buffer.length, null);
      if (bytesRead === 0) break;
      this.bytes += bytesRead;
      if (this.bytes > this.budget.bytes) throw new SyncQuota();
      size += bytesRead;
      hash.update(this.buffer.subarray(0, bytesRead));
    }
    if (BigInt(size) !== stat.size) throw new SyncReject();
    const result = hash.digest("hex");
    this.hashes.set(inode, result);
    return result;
  }
  private async emit(entry: InspectedEntry): Promise<void> {
    const row = entry.type === "other" ? entry : { ...entry, mtimeNs: String(entry.mtimeNs) };
    const line = JSON.stringify(row) + "\n";
    this.lines.push(line);
    this.pendingBytes += Buffer.byteLength(line);
    if (this.pendingBytes >= chunkBytes) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.pendingBytes === 0) return;
    await this.write(this.lines.join(""));
    this.lines.length = 0;
    this.pendingBytes = 0;
  }
}

export async function inspectWorkspace(
  fs: WorkspaceFilesystem,
  path: string,
  budget: InspectionLimits = limits,
  write: InspectionWrite = (chunk) => Bun.write(Bun.stdout, chunk),
): Promise<void> {
  const wanted = await readWantedFiles();
  const { parentFd, workspaceFd } = fs.openWorkspace(path);
  try {
    const { dev } = await fs.entryStat(workspaceFd);
    const id = await fs.mountId(workspaceFd);
    const inspection = new WorkspaceInspection(fs, { dev, id }, budget, wanted, write);
    await inspection.walk(workspaceFd, "");
    await inspection.flush();
  } finally {
    fs.closeFd(workspaceFd);
    fs.closeFd(parentFd);
  }
}
