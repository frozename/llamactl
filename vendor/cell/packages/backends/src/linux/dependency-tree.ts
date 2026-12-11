import { SyncReject } from "@cell/executor";
import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { fchmod, fchown } from "node:fs";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";

import type { Identity, WorkspaceFilesystem } from "./workspace-fs.js";

import { directoryNames, missing, readChunks } from "./dependency-inputs.js";

export class InvalidDependencyTree extends Error {}

export interface PublishPlan {
  readonly inputs: readonly string[];
  readonly members: readonly string[];
}

interface TreeContext {
  readonly fs: WorkspaceFilesystem;
  readonly owner: Identity;
  readonly device: bigint;
  readonly mount: string | undefined;
  readonly allowed: ReadonlyMap<string, boolean> | undefined;
  readonly entries: ManifestEntry[];
}

type ManifestEntry = readonly [string, "d" | "f" | "l", number, number, string];

const own = promisify(fchown);
const chmod = promisify(fchmod);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function invalid(): never {
  throw new InvalidDependencyTree("Invalid prepared dependency tree");
}

const modeOf = (mode: bigint): number => Number(mode & 0o7777n);

async function rootContext(
  fs: WorkspaceFilesystem,
  fd: number,
  owner: Identity,
  allowed?: ReadonlyMap<string, boolean>,
): Promise<TreeContext> {
  return {
    fs,
    owner,
    allowed,
    device: (await fs.entryStat(fd)).dev,
    mount: await fs.mountId(fd),
    entries: [],
  };
}

async function checkedStat(
  ctx: TreeContext,
  fd: number,
): ReturnType<WorkspaceFilesystem["entryStat"]> {
  const stat = await ctx.fs.entryStat(fd);
  if (stat.dev !== ctx.device || (await ctx.fs.mountId(fd)) !== ctx.mount) invalid();
  return stat;
}

function decodeName(raw: Buffer): string {
  try {
    return decoder.decode(raw);
  } catch {
    return invalid();
  }
}

function linkTarget(raw: Buffer | undefined, path: string): string {
  if (raw === undefined) invalid();
  const target = decodeName(raw);
  if (target.startsWith("/")) invalid();
  let depth = path.split("/").length - 1;
  let leadingParents = true;
  for (const segment of target.split("/")) {
    if (segment === "..") {
      // A preceding name could resolve through another symlink, so lexical depth is no longer reliable.
      depth -= 1;
      if (!leadingParents || depth < 0) invalid();
    } else leadingParents = false;
  }
  return target;
}

async function applyMode(ctx: TreeContext, fd: number, mode: number): Promise<void> {
  const stat = await ctx.fs.entryStat(fd);
  if (ctx.allowed === undefined) {
    if (
      stat.uid !== BigInt(ctx.owner.uid) ||
      stat.gid !== BigInt(ctx.owner.gid) ||
      modeOf(stat.mode) !== mode
    )
      invalid();
  } else {
    await own(fd, ctx.owner.uid, ctx.owner.gid);
    await chmod(fd, mode);
  }
}

async function hashFile(fd: number): Promise<{ size: number; digest: string }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of readChunks(fd)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, digest: hash.digest("hex") };
}

async function walkFile(
  ctx: TreeContext,
  parent: number,
  name: string,
  path: string,
  mode: number,
): Promise<ManifestEntry> {
  const fd = ctx.fs.openRegular(parent, name);
  try {
    const stat = await checkedStat(ctx, fd);
    if (!stat.isFile()) invalid();
    await applyMode(ctx, fd, mode);
    const { size, digest } = await hashFile(fd);
    if (BigInt(size) !== stat.size) invalid();
    return [path, "f", mode, size, digest];
  } finally {
    ctx.fs.closeFd(fd);
  }
}

async function walkEntry(
  ctx: TreeContext,
  parent: number,
  name: string,
  path: string,
  insideModules: boolean,
  allowLeaf: boolean,
): Promise<ManifestEntry> {
  const { fs, owner } = ctx;
  const fd = fs.openEntry(parent, name);
  try {
    const stat = await checkedStat(ctx, fd);
    const mode = modeOf(stat.mode);
    if ((mode & 0o6000) !== 0 || (!allowLeaf && !stat.isDirectory())) invalid();
    if (stat.isDirectory()) {
      const directory = fs.childDirectory(parent, name);
      if (directory === undefined) invalid();
      try {
        await walkDirectory(ctx, directory, path, insideModules);
      } finally {
        fs.closeFd(directory);
      }
      return [path, "d", 0o555, 0, ""];
    }
    if (stat.isFile())
      return await walkFile(ctx, parent, name, path, (mode & 0o111) === 0 ? 0o444 : 0o555);
    if (!stat.isSymbolicLink() || mode !== 0o777) invalid();
    const target = linkTarget(fs.readLink(fd, parent, name), path);
    if (stat.uid !== BigInt(owner.uid) || stat.gid !== BigInt(owner.gid)) {
      if (ctx.allowed === undefined) invalid();
      // stageLink sets ownership through fchownat without following the link.
      fs.removeEntry(parent, name);
      fs.stageLink(parent, name, target, owner);
    }
    return [path, "l", mode, Buffer.byteLength(target), target];
  } finally {
    fs.closeFd(fd);
  }
}

async function walkDirectory(
  ctx: TreeContext,
  fd: number,
  prefix = "",
  insideModules = false,
): Promise<void> {
  const stat = await checkedStat(ctx, fd);
  if ((modeOf(stat.mode) & 0o6000) !== 0) invalid();
  for await (const raw of directoryNames(ctx.fs, fd)) {
    if (ctx.entries.length >= 1_000_000) invalid();
    const name = decodeName(raw);
    const path = prefix === "" ? name : `${prefix}/${name}`;
    const allowed = ctx.allowed?.get(path);
    if (ctx.allowed !== undefined && !insideModules && allowed === undefined) invalid();
    // Reserve the directory's slot before visiting children.
    const index = ctx.entries.length;
    ctx.entries.push([path, "d", 0, 0, ""]);
    ctx.entries[index] = await walkEntry(
      ctx,
      fd,
      name,
      path,
      insideModules || allowed === true || ctx.allowed === undefined,
      insideModules || ctx.allowed === undefined,
    );
  }
  await applyMode(ctx, fd, 0o555);
}

function manifestBytes(entries: ManifestEntry[]): Uint8Array {
  entries.sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  return Buffer.from(JSON.stringify(entries) + "\n");
}

function allowedPaths(members: readonly string[]): Map<string, boolean> {
  const allowed = new Map<string, boolean>([["node_modules", true]]);
  for (const member of members) {
    let ancestor = member;
    while (ancestor !== ".") {
      if (allowed.has(ancestor)) break;
      allowed.set(ancestor, false);
      ancestor = dirname(ancestor);
    }
    allowed.set(`${member}/node_modules`, true);
  }
  return allowed;
}

async function removeTree(ctx: TreeContext, parent: number, name: string | Buffer): Promise<void> {
  const { fs } = ctx;
  let fd: number | undefined;
  try {
    fd = fs.childDirectory(parent, name);
  } catch (error) {
    if (!(error instanceof SyncReject)) throw error;
  }
  if (fd !== undefined) {
    try {
      await checkedStat(ctx, fd);
      for await (const child of directoryNames(fs, fd)) await removeTree(ctx, fd, child);
    } finally {
      fs.closeFd(fd);
    }
  }
  fs.removeEntry(parent, name);
}

function removeInputs(
  fs: WorkspaceFilesystem,
  treeFd: number,
  plan: PublishPlan,
  allowed: ReadonlyMap<string, boolean>,
): void {
  const parents = new Set<string>();
  for (const input of plan.inputs) {
    const parent = dirname(input);
    const fd = fs.pathParent(treeFd, parent === "." ? [] : parent.split("/"));
    if (fd < 0) continue;
    try {
      fs.removeEntry(fd, basename(input), true);
    } finally {
      fs.closeFd(fd);
    }
    for (let path = parent; path !== "." && !allowed.has(path); path = dirname(path))
      parents.add(path);
  }
  for (const path of [...parents].sort((a, b) => b.length - a.length)) {
    const parts = path.split("/");
    const leaf = parts.pop() ?? "";
    const fd = fs.pathParent(treeFd, parts);
    if (fd < 0) continue;
    try {
      fs.removeEntry(fd, leaf, true);
    } finally {
      fs.closeFd(fd);
    }
  }
}

async function* singleChunk(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield await Promise.resolve(bytes);
}

async function prepareManifest(
  fs: WorkspaceFilesystem,
  dir: number,
  plan: PublishPlan,
  owner: Identity,
): Promise<{ manifestSha256: string; bytes: number; inodes: number }> {
  const allowed = allowedPaths(plan.members);
  const ctx = await rootContext(fs, dir, owner, allowed);
  if ((modeOf((await fs.entryStat(dir)).mode) & 0o6000) !== 0) invalid();
  await removeTree(ctx, dir, "cache");
  for await (const name of directoryNames(fs, dir)) {
    if (name.toString() !== "tree") invalid();
  }
  const tree = fs.childDirectory(dir, "tree");
  if (tree === undefined) invalid();
  try {
    await checkedStat(ctx, tree);
    removeInputs(fs, tree, plan, allowed);
    fs.mkdirIn(tree, "node_modules", true);
    await walkDirectory(ctx, tree);
  } finally {
    fs.closeFd(tree);
  }
  const manifest = manifestBytes(ctx.entries);
  await fs.stageFile(dir, "manifest.json", 0o444, owner, singleChunk(manifest));
  await applyMode(ctx, dir, 0o555);
  return {
    manifestSha256: createHash("sha256").update(manifest).digest("hex"),
    bytes: ctx.entries.reduce((total, entry) => total + (entry[1] === "f" ? entry[3] : 0), 0),
    inodes: ctx.entries.length,
  };
}

function moveToTrash(fs: WorkspaceFilesystem, parent: number, name: string, trash: number): void {
  try {
    fs.moveEntry(parent, name, trash, randomBytes(16).toString("hex"));
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function openNamespace(fs: WorkspaceFilesystem, path: string): number {
  const entries = fs.openParent(dirname(path));
  try {
    fs.mkdirIn(entries, basename(path), true);
    return fs.openBatch(entries, basename(path));
  } finally {
    fs.closeFd(entries);
  }
}

export async function publishDependencyTree(
  fs: WorkspaceFilesystem,
  staging: string,
  namespace: string,
  cacheKey: string,
  trash: string,
  plan: PublishPlan,
  owner: Identity,
  syncFilesystem: (fd: number) => void,
): ReturnType<typeof prepareManifest> {
  const { parentFd, workspaceFd } = fs.openWorkspace(staging);
  try {
    const result = await prepareManifest(fs, workspaceFd, plan, owner).catch((error: unknown) => {
      if (error instanceof SyncReject) invalid();
      throw error;
    });
    syncFilesystem(workspaceFd);
    const namespaceFd = openNamespace(fs, namespace);
    try {
      const trashFd = fs.openParent(trash);
      try {
        moveToTrash(fs, namespaceFd, cacheKey, trashFd);
        fs.moveEntry(parentFd, basename(staging), namespaceFd, cacheKey);
        await fs.syncDirectory(namespaceFd);
        // The namespace itself may have been created by this publish.
        const entriesFd = fs.openParent(dirname(namespace));
        try {
          await fs.syncDirectory(entriesFd);
        } finally {
          fs.closeFd(entriesFd);
        }
      } finally {
        fs.closeFd(trashFd);
      }
    } finally {
      fs.closeFd(namespaceFd);
    }
    return result;
  } finally {
    fs.closeFd(workspaceFd);
    fs.closeFd(parentFd);
  }
}

export async function verifyDependencyTree(
  fs: WorkspaceFilesystem,
  entry: string,
  owner: Identity,
): Promise<boolean> {
  const parent = openEntryNamespace(fs, entry);
  if (parent === undefined) return false;
  try {
    const dir = fs.childDirectory(parent, basename(entry));
    if (dir === undefined) return false;
    try {
      await verifyManifest(fs, dir, owner);
      return true;
    } finally {
      fs.closeFd(dir);
    }
  } catch (error) {
    if (error instanceof SyncReject || missing(error)) invalid();
    throw error;
  } finally {
    fs.closeFd(parent);
  }
}

async function verifyManifest(
  fs: WorkspaceFilesystem,
  dir: number,
  owner: Identity,
): Promise<void> {
  const ctx = await rootContext(fs, dir, owner);
  await applyMode(ctx, dir, 0o555);
  for await (const name of directoryNames(fs, dir)) {
    if (name.toString() !== "tree" && name.toString() !== "manifest.json") invalid();
  }
  const tree = fs.openBatch(dir, "tree");
  try {
    const modules = fs.openBatch(tree, "node_modules");
    fs.closeFd(modules);
    await walkDirectory(ctx, tree);
  } finally {
    fs.closeFd(tree);
  }
  const expected = manifestBytes(ctx.entries);
  const manifest = await walkFile(ctx, dir, "manifest.json", "manifest.json", 0o444);
  if (
    manifest[3] !== expected.length ||
    manifest[4] !== createHash("sha256").update(expected).digest("hex")
  )
    invalid();
}

function openEntryNamespace(fs: WorkspaceFilesystem, entry: string): number | undefined {
  const entries = fs.openParent(dirname(dirname(entry)));
  try {
    return fs.childDirectory(entries, basename(dirname(entry)));
  } finally {
    fs.closeFd(entries);
  }
}

export function discardDependencyTree(fs: WorkspaceFilesystem, entry: string, trash: string): void {
  const parent = openEntryNamespace(fs, entry);
  if (parent === undefined) return;
  try {
    const trashFd = fs.openParent(trash);
    try {
      moveToTrash(fs, parent, basename(entry), trashFd);
    } finally {
      fs.closeFd(trashFd);
    }
  } finally {
    fs.closeFd(parent);
  }
}
