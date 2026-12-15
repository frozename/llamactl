import { SyncLeaseInvalid, SyncQuota, SyncReject, SyncUnavailable } from "@cell/executor";
import { exit } from "node:process";
import { setImmediate } from "node:timers/promises";

import type { Identity, WorkspaceFilesystem } from "./workspace-fs.js";
import type { InstallEntry, WorkspaceBatch } from "./workspace-protocol.js";

import { linuxWorkspaceFilesystem } from "./workspace-fs.js";
import { WorkspaceInput } from "./workspace-input.js";
import { inspectWorkspace } from "./workspace-inspect.js";
import { batchExit, stagingReadyByte } from "./workspace-protocol.js";
import { WorkspaceRemovalTree } from "./workspace-source.js";
import { runTreeCommand, type TreeCommand, workspaceTreeAction } from "./workspace-tree.js";

function target(path: string): { parts: string[]; name: string } {
  const parts = path.split("/");
  const name = parts.pop();
  if (name === undefined) throw new SyncReject();
  return { parts, name };
}

class MarkerlessFailure extends Error {}

interface HelperOptions {
  readonly argv?: readonly string[];
  readonly readInput?: () => ReadableStream<Uint8Array>;
  readonly removalEntryLimit?: number;
}

class WorkspaceTransaction {
  private readonly input: WorkspaceInput;
  private readonly fs: WorkspaceFilesystem;
  private readonly removalEntryLimit: number | undefined;

  constructor(fs: WorkspaceFilesystem, options: HelperOptions) {
    this.fs = fs;
    this.input = new WorkspaceInput(options.readInput?.());
    this.removalEntryLimit = options.removalEntryLimit;
  }

  private async permit(): Promise<void> {
    await Bun.write(Bun.stdout, Uint8Array.of(stagingReadyByte));
    await this.input.beginPublication();
  }

  private async permitPublish(stageFd: number, parentFd: number, key: string): Promise<void> {
    await this.permit();
    await this.fs.markPublish(stageFd, parentFd, key);
  }

  private async removePaths(workspaceFd: number, paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    const { dev } = await this.fs.entryStat(workspaceFd);
    const id = await this.fs.mountId(workspaceFd);
    const tree = new WorkspaceRemovalTree(
      this.fs,
      { dev, id },
      () => {
        this.input.check();
      },
      this.removalEntryLimit,
    );
    for (const path of paths) {
      await setImmediate();
      this.input.check();
      const { parts, name } = target(path);
      const parentFd = this.fs.pathParent(workspaceFd, parts);
      if (parentFd < 0) continue;
      try {
        await tree.checkMount(parentFd);
        await tree.remove(parentFd, name);
        await this.fs.syncDirectory(parentFd);
      } finally {
        this.fs.closeFd(parentFd);
      }
    }
  }

  private async prepareEntry(
    batchFd: number,
    entry: InstallEntry,
    key: string,
    owner: Identity,
  ): Promise<void> {
    await this.input.expectEntry(entry);
    if (entry.type === "file")
      await this.fs.stageFile(batchFd, key, entry.mode, owner, this.input.bytes(entry.size));
    if (entry.type === "directory") await this.fs.stageDirectory(batchFd, key, owner);
    if (entry.type === "symlink") this.fs.stageLink(batchFd, key, entry.link, owner);
    this.fs.setTimestamp(batchFd, key, entry.mtime);
  }

  private async publishEntry(
    batchFd: number,
    workspaceFd: number,
    entry: InstallEntry,
    key: string,
  ): Promise<void> {
    const { parts, name } = target(entry.path);
    const parentFd = this.fs.pathParent(workspaceFd, parts);
    if (parentFd < 0) throw new SyncReject();
    try {
      if (entry.type === "directory") {
        const existingFd = this.fs.childDirectory(parentFd, name);
        if (existingFd !== undefined) {
          this.fs.closeFd(existingFd);
          return;
        }
      }
      this.fs.moveEntry(batchFd, key, parentFd, name);
      await this.fs.syncDirectory(parentFd);
    } finally {
      this.fs.closeFd(parentFd);
    }
  }

  private async finishDirectory(workspaceFd: number, entry: InstallEntry): Promise<void> {
    const { parts, name } = target(entry.path);
    const parentFd = this.fs.pathParent(workspaceFd, parts);
    if (parentFd < 0) throw new SyncReject();
    try {
      const dirFd = this.fs.childDirectory(parentFd, name);
      if (dirFd === undefined) throw new SyncReject();
      try {
        await this.fs.directoryMode(dirFd, entry.mode);
        this.input.check();
        this.fs.setTimestamp(parentFd, name, entry.mtime);
        await this.fs.syncDirectory(dirFd);
        await this.fs.syncDirectory(parentFd);
      } finally {
        this.fs.closeFd(dirFd);
      }
    } finally {
      this.fs.closeFd(parentFd);
    }
  }

  private async applyBatch(
    batchFd: number,
    workspaceFd: number,
    batch: WorkspaceBatch,
    owner: Identity,
    permit: () => Promise<void>,
  ): Promise<void> {
    const ordered = batch.install.map((entry, i) => ({ entry, key: String(i) }));
    const directories = ordered.filter(({ entry }) => entry.type === "directory");
    directories.sort((a, b) => a.entry.path.split("/").length - b.entry.path.split("/").length);
    for (const { entry, key } of ordered) await this.prepareEntry(batchFd, entry, key, owner);
    await permit();
    await this.removePaths(workspaceFd, batch.remove);
    let rootFilesPending = false;
    try {
      for (const { entry, key } of [
        ...directories,
        ...ordered.filter(({ entry }) => entry.type !== "directory"),
      ]) {
        await setImmediate();
        this.input.check();
        const rootFile = entry.type === "file" && !entry.path.includes("/");
        if (!rootFile && rootFilesPending) {
          rootFilesPending = false;
          await this.fs.syncDirectory(workspaceFd);
          this.input.check();
        }
        if (rootFile) {
          this.fs.moveEntry(batchFd, key, workspaceFd, entry.path);
          rootFilesPending = true;
        } else {
          await this.publishEntry(batchFd, workspaceFd, entry, key);
        }
      }
    } finally {
      if (rootFilesPending) await this.fs.syncDirectory(workspaceFd);
    }
    for (const { entry } of directories.reverse()) {
      this.input.check();
      await this.finishDirectory(workspaceFd, entry);
    }
  }

  private async applyStagedBatch(
    stageFd: number,
    key: string,
    workspaceFd: number,
    batch: WorkspaceBatch,
    owner: Identity,
    permit: () => Promise<void>,
  ): Promise<void> {
    const batchFd = this.fs.openBatch(stageFd, key);
    try {
      await this.applyBatch(batchFd, workspaceFd, batch, owner, permit);
    } finally {
      this.fs.closeFd(batchFd);
    }
  }

  private async removeOnly(
    parentFd: number,
    workspaceFd: number,
    key: string,
    paths: readonly string[],
    track: boolean,
  ): Promise<void> {
    await this.permit();
    let stageFd: number | undefined;
    let markerless = false;
    try {
      if (track) {
        try {
          stageFd = await this.fs.markerStage(parentFd);
          await this.fs.markPublish(stageFd, parentFd, key);
        } catch (error) {
          if (!(error instanceof SyncUnavailable) || !error.message.endsWith("ENOSPC")) throw error;
          markerless = true;
        }
      }
      try {
        await this.removePaths(workspaceFd, paths);
      } catch (error) {
        if (markerless) throw new MarkerlessFailure();
        throw error;
      }
    } finally {
      if (stageFd !== undefined) this.fs.closeFd(stageFd);
    }
  }

  async apply(path: string, key: string, trackPublish: boolean): Promise<void> {
    const batch = await this.input.readBatch();
    const workspace = this.fs.openWorkspace(path);
    try {
      if (batch.install.length === 0) {
        await this.removeOnly(
          workspace.parentFd,
          workspace.workspaceFd,
          key,
          batch.remove,
          trackPublish,
        );
        return;
      }
      await this.fs.preflight(workspace, {
        bytes: batch.bytes,
        entries: batch.install.length + Number(trackPublish),
      });
      const owner = await this.fs.workspaceOwner(workspace.workspaceFd);
      const stageFd = await this.fs.openStage(workspace.parentFd, key);
      try {
        const permit = (): Promise<void> =>
          trackPublish ? this.permitPublish(stageFd, workspace.parentFd, key) : this.permit();
        await this.applyStagedBatch(
          stageFd,
          key,
          workspace.workspaceFd,
          batch,
          owner,
          permit,
        ).catch(async (error: unknown) => {
          await this.fs.sweepBatch(stageFd, key).catch(() => undefined);
          throw error;
        });
        await this.fs.sweepBatch(stageFd, key);
        this.input.check();
      } finally {
        this.fs.closeFd(stageFd);
      }
    } finally {
      this.fs.closeFd(workspace.workspaceFd);
      this.fs.closeFd(workspace.parentFd);
    }
  }
}

async function run(
  fs: WorkspaceFilesystem,
  command: TreeCommand,
  inspect: typeof inspectWorkspace,
  options: HelperOptions,
): Promise<number> {
  const [action, path, key, leaseId] = options.argv ?? Bun.argv.slice(2);
  if (path === undefined || key === undefined || !/^[a-f0-9]{64}$/.test(key))
    throw new SyncReject();
  if (action === "apply" || action === "publish") {
    await new WorkspaceTransaction(fs, options).apply(path, key, action === "publish");
    return 0;
  }
  if (action === "inspect") {
    await inspect(fs, path);
    return 0;
  }
  const parentFd = fs.openParent(path);
  try {
    if (action === "measure-tree" || action === "remove-tree")
      return await workspaceTreeAction(fs, parentFd, path, action, leaseId, command);
    if (action === "pending" || action === "clear")
      return (await fs.publishMarker(parentFd, key, action === "clear")) ? 1 : 0;
    if (action !== "sweep") throw new SyncReject();
    await fs.sweepStage(parentFd, key);
    return 0;
  } finally {
    fs.closeFd(parentFd);
  }
}

function reportDiagnostic(error: unknown): void {
  if (error instanceof SyncUnavailable) console.error(error.message);
  else if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z0-9_]{1,32}$/.test(error.code)
  )
    console.error(`workspace filesystem: ${error.code}`);
  else console.error("workspace helper operation failed");
}

export async function workspaceHelperMain(
  filesystem: () => WorkspaceFilesystem,
  command: TreeCommand = runTreeCommand,
  inspect: typeof inspectWorkspace = inspectWorkspace,
  options: HelperOptions = {},
): Promise<void> {
  try {
    exit(await run(filesystem(), command, inspect, options));
  } catch (error) {
    if (error instanceof MarkerlessFailure) exit(batchExit.unproven);
    if (error instanceof SyncReject) exit(batchExit.reject);
    if (error instanceof SyncLeaseInvalid) exit(batchExit.cancelled);
    if (error instanceof SyncQuota) exit(batchExit.quota);
    reportDiagnostic(error);
    exit(batchExit.unavailable);
  }
}

if (import.meta.main) await workspaceHelperMain(linuxWorkspaceFilesystem);
