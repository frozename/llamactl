#!/usr/bin/env bun
// The vendored copy must be executable with Bun alone.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const MANIFEST_NAME = "cell-snapshot.json";
export const SNAPSHOT_SCHEMA = "cell-snapshot/v1";
export const COMMIT_SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export interface SnapshotFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface SnapshotPackage {
  readonly name: string;
  readonly version: string;
  readonly path: string;
}

export interface SnapshotManifest {
  readonly schema: typeof SNAPSHOT_SCHEMA;
  readonly commit: string;
  readonly packages: readonly SnapshotPackage[];
  readonly files: readonly SnapshotFile[];
  readonly treeDigest: string;
}

interface VerifyResult {
  readonly code: 0 | 1 | 2;
  readonly lines: readonly string[];
}

export function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function treeDigest(files: readonly SnapshotFile[]): string {
  return sha256(
    [...files]
      .sort((a, b) => comparePaths(a.path, b.path))
      .map(({ path, sha256: hash }) => `${hash}  ${path}\n`)
      .join(""),
  );
}

export function isSnapshotPath(path: string): boolean {
  return (
    !/^[a-z]:/i.test(path) &&
    !/[\\\r\n]/.test(path) &&
    !path.includes("\0") &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFile(value: unknown): value is SnapshotFile {
  return (
    isRecord(value) &&
    typeof value["path"] === "string" &&
    isSnapshotPath(value["path"]) &&
    typeof value["sha256"] === "string" &&
    SHA256.test(value["sha256"]) &&
    typeof value["size"] === "number" &&
    Number.isSafeInteger(value["size"]) &&
    value["size"] >= 0
  );
}

function isPackage(value: unknown): value is SnapshotPackage {
  return (
    isRecord(value) &&
    typeof value["name"] === "string" &&
    typeof value["version"] === "string" &&
    typeof value["path"] === "string" &&
    isSnapshotPath(value["path"])
  );
}

function isManifest(value: unknown): value is SnapshotManifest {
  if (!isRecord(value) || value["schema"] !== SNAPSHOT_SCHEMA) return false;
  const { commit, packages, files, treeDigest: digest } = value;
  return (
    typeof commit === "string" &&
    COMMIT_SHA.test(commit) &&
    Array.isArray(packages) &&
    packages.every(isPackage) &&
    Array.isArray(files) &&
    files.every(isFile) &&
    new Set(files.map((file) => file.path)).size === files.length &&
    typeof digest === "string" &&
    SHA256.test(digest)
  );
}

async function readManifest(dir: string): Promise<unknown> {
  const path = join(dir, MANIFEST_NAME);
  if (!(await lstat(path)).isFile()) throw new Error("not a regular file");
  return JSON.parse(await readFile(path, "utf8"));
}

interface Walk {
  readonly pending: Map<string, SnapshotFile>;
  readonly changes: Map<string, string>;
}

function isDependencyLink(name: string, info: Awaited<ReturnType<typeof lstat>>): boolean {
  return name === "node_modules" && (info.isDirectory() || info.isSymbolicLink());
}

async function walk(dir: string, prefix: string, state: Walk): Promise<void> {
  for (const name of await readdir(dir)) {
    if (prefix === "" && name === MANIFEST_NAME) continue;
    const path = `${prefix}${name}`;
    const absolute = join(dir, name);
    const info = await lstat(absolute);
    if (isDependencyLink(name, info)) continue;
    const file = state.pending.get(path);
    state.pending.delete(path);

    if (info.isDirectory()) await walk(absolute, `${path}/`, state);
    const change = await fileChange(absolute, info, file);
    if (change !== undefined) state.changes.set(path, change);
  }
}

async function fileChange(
  path: string,
  info: Awaited<ReturnType<typeof lstat>>,
  file: SnapshotFile | undefined,
): Promise<"added" | "modified" | undefined> {
  if (file === undefined) return info.isDirectory() ? undefined : "added";
  if (!info.isFile() || info.size !== file.size) return "modified";
  return sha256(await readFile(path)) === file.sha256 ? undefined : "modified";
}

export async function verifySnapshot(
  dir: string,
  expectedCommit?: string,
  expectedTreeDigest?: string,
): Promise<VerifyResult> {
  const manifest = await readManifest(dir).catch(() => null);
  if (!isManifest(manifest)) return { code: 2, lines: ["missing or invalid snapshot manifest"] };
  if (expectedCommit !== undefined && manifest.commit !== expectedCommit) {
    return { code: 2, lines: ["manifest commit mismatch"] };
  }
  if (expectedTreeDigest !== undefined && manifest.treeDigest !== expectedTreeDigest) {
    return { code: 1, lines: ["treeDigest differs from pinned value"] };
  }

  const pending = new Map(manifest.files.map((file) => [file.path, file]));
  const changes = new Map<string, string>();
  try {
    await walk(dir, "", { pending, changes });
  } catch {
    return { code: 1, lines: ["cannot read snapshot tree"] };
  }
  for (const path of pending.keys()) changes.set(path, "removed");
  const lines = [...changes]
    .sort(([a], [b]) => comparePaths(a, b))
    .map(([path, change]) => `${change} ${path}`);
  if (treeDigest(manifest.files) !== manifest.treeDigest)
    lines.push("manifest treeDigest mismatch");
  return lines.length === 0
    ? { code: 0, lines: [`treeDigest ${manifest.treeDigest}`] }
    : { code: 1, lines };
}

interface VerifyOptions {
  readonly dir: string;
  readonly commit: string | undefined;
  readonly digest: string | undefined;
}

function verifyOptions(argv: readonly string[]): VerifyOptions | undefined {
  const [dir, ...flags] = argv;
  if (dir === undefined || dir === "" || dir.startsWith("-")) return undefined;
  let commit: string | undefined;
  let digest: string | undefined;
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i];
    const value = flags[i + 1];
    if (value === undefined) return undefined;
    if (flag === "--commit" && commit === undefined && COMMIT_SHA.test(value)) {
      commit = value;
    } else if (flag === "--tree-digest" && digest === undefined && SHA256.test(value)) {
      digest = value;
    } else {
      return undefined;
    }
  }
  return { dir, commit, digest };
}

export async function verifyCommand(argv: readonly string[]): Promise<number> {
  const options = verifyOptions(argv);
  if (options === undefined) {
    process.stderr.write(
      "usage: verify-snapshot.ts <dir> [--commit <sha>] [--tree-digest <hex>]\n",
    );
    return 2;
  }
  const { code, lines } = await verifySnapshot(options.dir, options.commit, options.digest);
  const stream = code === 2 ? process.stderr : process.stdout;
  for (const line of lines) stream.write(`${line}\n`);
  return code;
}

if (import.meta.main) {
  process.exit(await verifyCommand(process.argv.slice(2)));
}
