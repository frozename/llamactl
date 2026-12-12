import type {
  CacheTuple,
  DependencyViews,
  EntryCheck,
  FillOutcome,
  ValidatedInputs,
} from "@cell/executor";

import { createHash, randomBytes } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import type { LinuxBackendOptions } from "./types.js";

import { type DependencyHelperCommands, runDependencyHelper } from "./dependency-helper-process.js";
import { dependencyExit } from "./dependency-helper.js";
import { missing, patchPath, readChunks, record } from "./dependency-inputs.js";
import { dependencyMemberPath } from "./paths.js";
import { confinedPath, realPath, safeVolumeSource, text } from "./validation.js";

type CacheAddress = Pick<CacheTuple, "namespace" | "cacheKey">;

function overlap(left: string, right: string): boolean {
  return resolve(left) === resolve(right) || confinedPath(left, right) || confinedPath(right, left);
}

export function configuredCacheRoot(root: string, options: LinuxBackendOptions): string {
  const cache = options.dependencyCacheRoot ?? join(root, "dependency-cache");
  if (
    !confinedPath(cache, root) ||
    !safeVolumeSource(cache) ||
    overlap(cache, options.workspaceRoot) ||
    overlap(cache, options.dependencyRoot)
  )
    throw new Error(
      "Dependency cache root must be confined and separate from workspace and dependency roots",
    );
  return cache;
}

function checkedAddress({ namespace, cacheKey }: CacheAddress): [string, string] {
  if (!/^[a-f0-9]{64}$/u.test(namespace) || !/^[a-f0-9]{64}$/u.test(cacheKey))
    throw new Error("Invalid dependency cache address");
  return [namespace, cacheKey];
}

function fileMode(mode: number): number {
  return mode & 0o7777;
}

// These paths are node-owned. Each parent is checked before a child is
// accessed, and opening the manifest also refuses a symlink at the leaf.
export function confinedIO<T, Args extends unknown[]>(
  root: string,
  path: string,
  operation: (path: string, ...args: Args) => T,
  ...args: Args
): T {
  if (!confinedPath(path, root)) throw new Error("Invalid dependency cache path");
  return operation(path, ...args);
}

function inspect(root: string, path: string): Promise<Stats> {
  return confinedIO<Promise<Stats>, [{ bigint: false }]>(root, path, lstat, { bigint: false });
}

class UnsafeCacheDirectory extends Error {}

async function privateDirectory(
  root: string,
  path: string,
  serviceUid: number,
  exactMode = true,
): Promise<number> {
  try {
    await confinedIO(root, path, mkdir, { mode: 0o700, recursive: false });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  const info = await inspect(root, path);
  if (
    !info.isDirectory() ||
    info.uid !== serviceUid ||
    (exactMode ? fileMode(info.mode) !== 0o700 : (info.mode & 0o022) !== 0)
  )
    throw new UnsafeCacheDirectory("Dependency cache directory is not private");
  return info.dev;
}

interface Layout {
  readonly root: string;
  readonly entries: string;
  readonly staging: string;
  readonly trash: string;
}

export class DependencyCache {
  private readonly verified = new Set<string>();
  private ready?: Promise<Layout>;

  private readonly root: string;
  private readonly cacheRoot: string;
  private readonly serviceUid: number;
  private readonly commands: DependencyHelperCommands;

  constructor(
    root: string,
    cacheRoot: string,
    serviceUid: number,
    commands: DependencyHelperCommands,
  ) {
    this.root = root;
    this.cacheRoot = cacheRoot;
    this.serviceUid = serviceUid;
    this.commands = commands;
  }

  private layout(): Promise<Layout> {
    this.ready ??= this.createLayout().catch((error: unknown) => {
      delete this.ready;
      throw error;
    });
    return this.ready;
  }

  private async createLayout(): Promise<Layout> {
    const root = await realPath(this.root);
    let cache = root;
    for (const part of relative(this.root, this.cacheRoot).split("/")) {
      cache = join(cache, part);
      await privateDirectory(
        root,
        cache,
        this.serviceUid,
        cache === join(root, relative(this.root, this.cacheRoot)),
      );
    }
    const entries = join(cache, "entries");
    const staging = join(cache, "staging");
    const trash = join(cache, "trash");
    const devices = await Promise.all(
      [entries, staging, trash].map(
        async (path) => await privateDirectory(root, path, this.serviceUid),
      ),
    );
    if (new Set(devices).size !== 1)
      throw new Error("Dependency cache directories are on different devices");
    return { root, entries, staging, trash };
  }

  private async entry(t: CacheAddress): Promise<string> {
    return join((await this.layout()).entries, ...checkedAddress(t));
  }

  async stage(): Promise<string> {
    const { staging } = await this.layout();
    const path = join(staging, randomBytes(16).toString("hex"));
    await confinedIO(staging, path, mkdir, { mode: 0o700, recursive: false });
    return path;
  }

  async sweepStaging(): Promise<void> {
    const { root, staging } = await this.layout();
    const children = await confinedIO<Promise<Dirent[]>, [{ withFileTypes: true }]>(
      root,
      staging,
      readdir,
      { withFileTypes: true },
    );
    for (const child of children) {
      if (child.isDirectory() && /^[0-9a-f]{32}$/u.test(child.name))
        await this.removeStage(join(staging, child.name));
    }
  }

  async checkEntry(
    t: CacheTuple,
    manifestSha256: string,
    depth: "fast" | "full",
  ): Promise<EntryCheck> {
    let entry: string;
    try {
      entry = await this.entry(t);
    } catch (error) {
      if (error instanceof UnsafeCacheDirectory) return "corrupt";
      throw error;
    }
    const { root } = await this.layout();
    const fast = await this.fastCheck(root, entry, manifestSha256);
    if (fast !== "valid") {
      this.verified.delete(entry);
      return fast;
    }
    if (depth === "fast" && this.verified.has(entry)) return "valid";
    this.verified.delete(entry);
    const { code } = await runDependencyHelper(this.commands, "verify", [entry]);
    if (code === dependencyExit.ok) {
      this.verified.add(entry);
      return "valid";
    }
    if (code === dependencyExit.absent) return "absent";
    if (code === dependencyExit.invalidTree) return "corrupt";
    throw new Error("Dependency cache verification unavailable");
  }

  private async fastCheck(root: string, entry: string, hash: string): Promise<EntryCheck> {
    try {
      const namespace = await inspect(root, dirname(entry));
      if (
        !namespace.isDirectory() ||
        namespace.uid !== this.serviceUid ||
        fileMode(namespace.mode) !== 0o700
      )
        return "corrupt";
      for (const path of [entry, join(entry, "tree"), join(entry, "tree", "node_modules")]) {
        const info = await inspect(root, path);
        if (!info.isDirectory() || info.uid !== this.serviceUid || fileMode(info.mode) !== 0o555)
          return "corrupt";
      }
      return (await this.matchesManifest(entry, hash)) ? "valid" : "corrupt";
    } catch (error) {
      if (missing(error)) return "absent";
      if (error instanceof Error && "code" in error && error.code === "ELOOP") return "corrupt";
      throw error;
    }
  }

  private async matchesManifest(entry: string, hash: string): Promise<boolean> {
    const path = join(entry, "manifest.json");
    if (!(await inspect(entry, path)).isFile()) return false;
    const file = await confinedIO(
      entry,
      path,
      open,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== this.serviceUid || fileMode(info.mode) !== 0o444)
        return false;
      const digest = createHash("sha256");
      for await (const chunk of readChunks(file.fd)) digest.update(chunk);
      return digest.digest("hex") === hash;
    } finally {
      await file.close();
    }
  }

  async discard(t: CacheTuple): Promise<void> {
    const entry = await this.entry(t);
    this.verified.delete(entry);
    const { trash } = await this.layout();
    const { code } = await runDependencyHelper(this.commands, "discard", [entry, trash]);
    if (code !== dependencyExit.ok) throw new Error("Dependency cache discard unavailable");
  }

  async cleanupStage(staging: string): Promise<void> {
    try {
      await this.removeStage(staging);
    } catch {
      console.error("Dependency staging removal failed");
    }
  }

  private async removeStage(staging: string): Promise<void> {
    const result = await this.commands.run(
      this.commands.base(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", staging], {
        outputMaxBytes: 4096,
        timeoutMs: 60_000,
      }),
    );
    if (result.code !== 0 || result.timedOut) throw new Error("Dependency staging removal failed");
  }

  async publish(
    t: CacheTuple,
    staging: string,
    paths: string[],
    members: string[],
    signal: AbortSignal,
  ): Promise<FillOutcome> {
    const entry = await this.entry(t);
    this.verified.delete(entry);
    const { trash } = await this.layout();
    const result = await runDependencyHelper(
      this.commands,
      "publish",
      [staging, dirname(entry), t.cacheKey, trash],
      { signal, body: { inputs: paths, members } },
    );
    if (signal.aborted)
      return { ok: false, reason: "aborted", detail: "Dependency fill was aborted" };
    if (result.code === dependencyExit.invalidTree)
      return { ok: false, reason: "build_failed", detail: "Invalid prepared dependency tree" };
    if (result.code !== dependencyExit.ok)
      return { ok: false, reason: "unavailable", detail: "Dependency publish unavailable" };
    return publishResult(result.stdout);
  }

  async viewSources(views: DependencyViews): Promise<
    | {
        root: string;
        members: { path: string; source: string }[];
      }
    | undefined
  > {
    const entry = await this.entry(views);
    const layout = await this.layout();
    const tree = join(entry, "tree");
    const root = join(tree, "node_modules");
    try {
      for (const path of [dirname(entry), entry, tree, root]) {
        if (!(await inspect(layout.root, path)).isDirectory())
          throw new Error("Dependency view source is not a real directory");
      }
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    const members: { path: string; source: string }[] = [];
    for (const path of views.members) {
      if (!dependencyMemberPath(path)) throw new Error("Invalid dependency member path");
      const source = await memberSource(tree, path);
      if (source !== undefined) members.push({ path, source });
    }
    return { root, members };
  }
}

async function memberSource(tree: string, path: string): Promise<string | undefined> {
  let source = tree;
  try {
    for (const part of [...path.split("/"), "node_modules"]) {
      source = join(source, part);
      if (!(await inspect(tree, source)).isDirectory()) return undefined;
    }
    return source;
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function unsigned(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function publishResult(stdout: Uint8Array): FillOutcome {
  const value: unknown = JSON.parse(text(stdout));
  if (!record(value)) throw new Error("Invalid dependency publish response");
  const { manifestSha256, bytes, inodes } = value;
  if (
    typeof manifestSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(manifestSha256) ||
    !unsigned(bytes) ||
    !unsigned(inodes)
  )
    throw new Error("Invalid dependency publish response");
  return { ok: true, manifestSha256, bytes, inodes };
}

export async function stageInputs(staging: string, inputs: ValidatedInputs): Promise<string[]> {
  const tree = join(staging, "tree");
  await confinedIO(staging, tree, mkdir, { mode: 0o700, recursive: false });
  await confinedIO(staging, join(staging, "cache"), mkdir, { mode: 0o700, recursive: false });
  const files = new Map<string, Uint8Array>([
    ["bun.lock", inputs.lockfile.bytes],
    ["package.json", inputs.rootManifest],
  ]);
  for (const { path, manifest } of inputs.members) {
    if (!dependencyMemberPath(path)) throw new Error("Invalid dependency member path");
    files.set(`${path}/package.json`, manifest);
  }
  for (const { path, bytes } of inputs.patches) {
    if (!patchPath(path)) throw new Error("Invalid patch path");
    files.set(path, bytes);
  }
  for (const [path, bytes] of files) {
    const leaf = join(tree, path);
    await confinedIO(staging, dirname(leaf), mkdir, { recursive: true, mode: 0o700 });
    await confinedIO(tree, leaf, writeFile, bytes, { flag: "wx", mode: 0o600 });
  }
  return [...files.keys()];
}
