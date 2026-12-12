import {
  type DependencyInputs,
  expandMembers,
  DEFAULT_DEPENDENCY_INPUT_LIMITS as limits,
  type MemberDirectory,
  parseMemberPatterns,
  PrepareInputError,
  SyncReject,
  SyncUnavailable,
} from "@cell/executor";
import { Buffer } from "node:buffer";
import { read } from "node:fs";
import { promisify } from "node:util";

import type { WorkspaceFilesystem } from "./workspace-fs.js";

import { dependencyPath } from "./paths.js";

export const inputOutputCap = 64 * 1024 * 1024;
export const inputRejections = new Set([
  "Lockfile is not a regular file",
  "Package manifest is not a regular file",
  "Patch file is not a regular file",
  "Invalid workspaces declaration",
  "Invalid workspace pattern",
  "Dependency inputs exceed size limit",
]);

const readChunk = promisify(read);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function missing(error: unknown): boolean {
  return (
    (error instanceof SyncUnavailable && error.message === "workspace filesystem: ENOENT") ||
    (error instanceof Error && "code" in error && error.code === "ENOENT")
  );
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function patchPath(path: string): boolean {
  return (
    dependencyPath(path) &&
    utf8.decode(Buffer.from(path)) === path &&
    path.endsWith(".patch") &&
    path.split("/").every((part) => !["node_modules", ".git"].includes(part.toLowerCase()))
  );
}

export async function* readChunks(fd: number, cap = Infinity): AsyncGenerator<Buffer> {
  let remaining = cap;
  while (remaining > 0) {
    const buffer = Buffer.alloc(Math.min(remaining, 64 * 1024));
    const { bytesRead } = await readChunk(fd, buffer, 0, buffer.length, null);
    if (bytesRead === 0) return;
    remaining -= bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function readInput(
  fs: WorkspaceFilesystem,
  parent: number,
  name: string,
  cap: number,
  diagnostic: string,
): Promise<Buffer | undefined> {
  try {
    const fd = fs.openRegular(parent, name);
    try {
      if (!(await fs.entryStat(fd)).isFile()) throw new SyncReject();
      const chunks: Buffer[] = [];
      for await (const chunk of readChunks(fd, cap + 1)) chunks.push(chunk);
      return Buffer.concat(chunks);
    } finally {
      fs.closeFd(fd);
    }
  } catch (error) {
    if (missing(error)) return undefined;
    if (error instanceof SyncReject) throw new PrepareInputError(diagnostic);
    throw error;
  }
}

function manifestObject(raw: Uint8Array | undefined): Record<string, unknown> {
  if (raw === undefined || raw.byteLength > limits.manifestBytes) return {};
  try {
    const value: unknown = JSON.parse(utf8.decode(raw));
    return record(value) ? value : {};
  } catch {
    return {};
  }
}

async function regularManifest(fs: WorkspaceFilesystem, dirFd: number): Promise<boolean> {
  try {
    const fd = fs.openEntry(dirFd, "package.json");
    try {
      return (await fs.entryStat(fd)).isFile();
    } finally {
      fs.closeFd(fd);
    }
  } catch (error) {
    if (missing(error) || error instanceof SyncReject) return false;
    throw error;
  }
}

function memberDirectory(fs: WorkspaceFilesystem, fd: number, parts: string[]): number {
  try {
    return fs.pathParent(fd, parts);
  } catch (error) {
    if (error instanceof SyncReject) return -1;
    throw error;
  }
}

export async function* directoryNames(fs: WorkspaceFilesystem, fd: number): AsyncGenerator<Buffer> {
  const directory = await fs.openSourceDirectory(fd);
  try {
    for (;;) {
      const entry = await directory.read();
      if (entry === null) return;
      if (Buffer.isBuffer(entry)) yield entry;
      else yield Buffer.from(entry.name);
    }
  } finally {
    await directory.close();
  }
}

function visibleMember(name: string, target: string): boolean {
  return (
    /^[A-Za-z0-9_@-][A-Za-z0-9._@-]*$/u.test(name) &&
    name.toLowerCase() !== "node_modules" &&
    (target === "*" || target === name)
  );
}

async function hasMemberManifest(
  fs: WorkspaceFilesystem,
  parent: number,
  name: string,
): Promise<boolean> {
  const child = memberDirectory(fs, parent, [name]);
  if (child < 0) return false;
  try {
    return await regularManifest(fs, child);
  } finally {
    fs.closeFd(child);
  }
}

async function listMembers(
  fs: WorkspaceFilesystem,
  root: number,
  parent: string,
  target: string,
): Promise<MemberDirectory[]> {
  const fd = memberDirectory(fs, root, parent === "" ? [] : parent.split("/"));
  if (fd < 0) return [];
  try {
    const entries: MemberDirectory[] = [];
    for await (const raw of directoryNames(fs, fd)) {
      const name = raw.toString("latin1");
      if (!visibleMember(name, target)) continue;
      if (await hasMemberManifest(fs, fd, name))
        entries.push({ name, directory: true, regularManifest: true });
      if (entries.length > limits.memberCount)
        throw new PrepareInputError("Dependency inputs exceed size limit");
    }
    return entries;
  } finally {
    fs.closeFd(fd);
  }
}

async function declaredMembers(
  fs: WorkspaceFilesystem,
  root: number,
  patterns: string[],
): Promise<ReadonlySet<string>> {
  const members = new Set<string>();
  for (const pattern of new Set(patterns)) {
    const parts = pattern.split("/");
    const target = parts.pop() ?? "";
    if (parts.some((part) => part.startsWith(".") || part.toLowerCase() === "node_modules"))
      continue;
    const entries = await listMembers(fs, root, parts.join("/"), target);
    for (const path of expandMembers([pattern], () => entries)) members.add(path);
    if (members.size > limits.memberCount)
      throw new PrepareInputError("Dependency inputs exceed size limit");
  }
  return members;
}

interface InputFrame {
  readonly kind: number;
  readonly path: string;
  readonly bytes: Uint8Array;
}

async function readMember(
  fs: WorkspaceFilesystem,
  root: number,
  path: string,
): Promise<Buffer | undefined> {
  const parent = memberDirectory(fs, root, path.split("/"));
  if (parent < 0) return undefined;
  try {
    return await readInput(
      fs,
      parent,
      "package.json",
      limits.manifestBytes,
      "Package manifest is not a regular file",
    );
  } finally {
    fs.closeFd(parent);
  }
}

async function readPatch(
  fs: WorkspaceFilesystem,
  root: number,
  path: string,
): Promise<Buffer | undefined> {
  const parts = path.split("/");
  const leaf = parts.pop() ?? "";
  try {
    const parent = fs.pathParent(root, parts);
    if (parent < 0) return undefined;
    try {
      return await readInput(
        fs,
        parent,
        leaf,
        limits.patchFileBytes,
        "Patch file is not a regular file",
      );
    } finally {
      fs.closeFd(parent);
    }
  } catch (error) {
    if (error instanceof SyncReject)
      throw new PrepareInputError("Patch file is not a regular file");
    throw error;
  }
}

async function* inputFrames(fs: WorkspaceFilesystem, root: number): AsyncGenerator<InputFrame> {
  const lock = await readInput(
    fs,
    root,
    "bun.lock",
    limits.lockfileBytes,
    "Lockfile is not a regular file",
  );
  if (lock !== undefined) yield { kind: 1, path: "bun.lock", bytes: lock };
  else {
    const binary = await readInput(
      fs,
      root,
      "bun.lockb",
      limits.lockfileBytes,
      "Lockfile is not a regular file",
    );
    if (binary !== undefined) yield { kind: 2, path: "bun.lockb", bytes: binary };
  }
  const manifest = await readInput(
    fs,
    root,
    "package.json",
    limits.manifestBytes,
    "Package manifest is not a regular file",
  );
  if (manifest !== undefined) yield { kind: 3, path: "package.json", bytes: manifest };
  const config = manifestObject(manifest);
  for (const path of await declaredMembers(fs, root, parseMemberPatterns(config["workspaces"]))) {
    const bytes = await readMember(fs, root, path);
    if (bytes !== undefined) yield { kind: 4, path, bytes };
  }
  yield* patchFrames(fs, root, config["patchedDependencies"]);
}

async function* patchFrames(
  fs: WorkspaceFilesystem,
  root: number,
  patches: unknown,
): AsyncGenerator<InputFrame> {
  if (!record(patches)) return;
  for (const path of new Set(Object.values(patches))) {
    if (typeof path !== "string" || !patchPath(path)) continue;
    const bytes = await readPatch(fs, root, path);
    if (bytes !== undefined) yield { kind: 5, path, bytes };
  }
}

function frameHeader({ kind, path, bytes }: InputFrame): Buffer {
  const name = Buffer.from(path, "utf8");
  const header = Buffer.alloc(9 + name.length);
  header.writeUInt8(kind);
  header.writeUInt32BE(name.length, 1);
  name.copy(header, 5);
  header.writeUInt32BE(bytes.byteLength, 5 + name.length);
  return header;
}

export async function collectDependencyInputs(
  fs: WorkspaceFilesystem,
  workspace: string,
): Promise<Buffer> {
  const { parentFd, workspaceFd } = fs.openWorkspace(workspace);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const frame of inputFrames(fs, workspaceFd)) {
      const header = frameHeader(frame);
      total += header.length + frame.bytes.byteLength;
      if (total > inputOutputCap)
        throw new PrepareInputError("Dependency inputs exceed size limit");
      chunks.push(header, frame.bytes);
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeFd(workspaceFd);
    fs.closeFd(parentFd);
  }
}

function malformed(): never {
  throw new Error("Malformed dependency input frame");
}

function* decodeFrames(output: Uint8Array): Generator<InputFrame> {
  const data = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
  let offset = 0;
  while (offset < data.length) {
    if (data.length - offset < 9) malformed();
    const kind = data.readUInt8(offset);
    const pathStart = offset + 5;
    const pathEnd = pathStart + data.readUInt32BE(offset + 1);
    if (pathEnd > data.length - 4) malformed();
    const bytesStart = pathEnd + 4;
    offset = bytesStart + data.readUInt32BE(pathEnd);
    if (offset > data.length) malformed();
    yield {
      kind,
      path: utf8.decode(data.subarray(pathStart, pathEnd)),
      bytes: data.subarray(bytesStart, offset),
    };
  }
}

export function decodeDependencyInputs(output: Uint8Array): DependencyInputs {
  let lockfile: DependencyInputs["lockfile"] = null;
  let rootManifest: Uint8Array | null = null;
  const members = new Map<string, Uint8Array>();
  const patches = new Map<string, Uint8Array>();
  for (const { kind, path, bytes } of decodeFrames(output)) {
    switch (kind) {
      case 1:
      case 2: {
        const name = kind === 1 ? "bun.lock" : "bun.lockb";
        if (path !== name || lockfile !== null) malformed();
        lockfile = { name, bytes };
        break;
      }
      case 3:
        if (path !== "package.json" || rootManifest !== null) malformed();
        rootManifest = bytes;
        break;
      case 4:
        addFramedFile(members, path, bytes, dependencyPath);
        break;
      case 5:
        addFramedFile(patches, path, bytes, patchPath);
        break;
      default:
        malformed();
    }
  }
  return {
    lockfile,
    rootManifest,
    members: [...members].map(([path, manifest]) => ({ path, manifest })),
    patches: [...patches].map(([path, bytes]) => ({ path, bytes })),
  };
}

function addFramedFile(
  files: Map<string, Uint8Array>,
  path: string,
  bytes: Uint8Array,
  valid: (path: string) => boolean,
): void {
  if (files.has(path) || !valid(path)) malformed();
  files.set(path, bytes);
}
