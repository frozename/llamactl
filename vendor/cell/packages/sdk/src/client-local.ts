import {
  hasNoCredentialContent,
  isDeniedFileBasename,
  MAX_TRANSFER_BYTES,
  PrepareRequestSchema,
  SyncPlanRequestSchema,
} from "@cell/contract";
import { createHash } from "node:crypto";
import { posix } from "node:path";

import type { ArchiveEntryInput } from "./archive-writer.js";
import type { ClientFileStat, ClientFileSystem } from "./client-filesystem.js";

import { DeferError, type RunClientDependencies } from "./client-api.js";
import {
  absolutePath,
  pathParts,
  protectedComponent,
  readClientState,
  wireText,
} from "./client-state.js";
import { decodeWireJson } from "./json.js";

type Local = Awaited<ReturnType<RunClientDependencies["readLocal"]>>;
type Snapshot = Local["snapshot"];
type Source = {
  fs: ClientFileSystem;
  root: string;
  entries: Map<string, ArchiveEntryInput>;
  bytes: number;
};

export type ClientCapturedSource = {
  /** Absolute POSIX path of an immutable directory holding the captured bytes.
   * Never a Git worktree; Git is not consulted. */
  readonly root: string;
  /** Worktree-relative paths Git tracked at capture time. */
  readonly tracked: readonly string[];
  /** Worktree-relative non-ignored untracked paths at capture time; intersected
   * with the enrollment's exact allowlist. */
  readonly untracked: readonly string[];
};

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function trackedPaths(git: string, root: string, mode: string[]): Promise<string[]> {
  const child = Bun.spawn({
    cmd: [
      git,
      "--git-dir",
      posix.join(root, ".git"),
      "--work-tree",
      root,
      "-c",
      "core.fsmonitor=false",
      "ls-files",
      ...mode,
      "-z",
    ],
    cwd: root,
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CEILING_DIRECTORIES: root,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [exit, stdout] = await Promise.all([
    child.exited,
    new Response(child.stdout).arrayBuffer(),
  ]);
  if (exit !== 0) throw new TypeError("Cannot enumerate worktree");
  const paths = wireText.decode(stdout).split("\0");
  if (paths.pop() !== "") throw new TypeError("Incomplete Git path list");
  return paths;
}

function trackedSource(path: string): boolean {
  const [first = "", ...rest] = pathParts(path);
  if (protectedComponent(first)) return false;
  if (rest.some(protectedComponent)) throw new TypeError("Tracked protected source path");
  return true;
}

function untrackedSource(paths: readonly string[]): Set<string> {
  for (const path of paths) {
    if (pathParts(path).some(protectedComponent)) throw new TypeError("Protected allowlist path");
  }
  return new Set(paths);
}

function metadata(
  path: string,
  stat: ClientFileStat,
): Pick<ArchiveEntryInput, "path" | "mode" | "mtime"> {
  return { path, mode: stat.mode & 0o777, mtime: Math.trunc(stat.mtimeMs) };
}

async function parents(
  source: Source,
  parts: readonly string[],
): Promise<ArchiveEntryInput[] | undefined> {
  const pending: ArchiveEntryInput[] = [];
  let path = "";
  for (const part of parts) {
    path = path === "" ? part : path + "/" + part;
    if (source.entries.has(path)) continue;
    const stat = await source.fs.lstat(source.root, path);
    if (stat === undefined) return undefined;
    if (stat.type !== "directory") throw new TypeError("Source parent is not a directory");
    pending.push({ ...metadata(path, stat), type: "directory" });
  }
  return pending;
}

async function fileEntry(
  source: Source,
  path: string,
  stat: ClientFileStat,
): Promise<ArchiveEntryInput> {
  if (isDeniedFileBasename(path)) throw new TypeError("Denied source file");
  const data = await source.fs.readFile(source.root, path);
  source.bytes += data.length;
  if (
    source.bytes > MAX_TRANSFER_BYTES ||
    !hasNoCredentialContent(
      Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("latin1"),
    )
  ) {
    throw new TypeError("Source content is not transferable");
  }
  return { ...metadata(path, stat), type: "file", data };
}

async function addEntry(source: Source, path: string, tracked: boolean): Promise<void> {
  const dirs = await parents(source, pathParts(path).slice(0, -1));
  if (dirs === undefined) return;
  const stat = await source.fs.lstat(source.root, path);
  if (stat === undefined) return;
  if (stat.type !== "file" && !tracked) return;
  if (stat.type === "file") {
    source.entries.set(path, await fileEntry(source, path, stat));
  } else if (stat.type === "symlink") {
    const link = await source.fs.readlink(source.root, path);
    source.entries.set(path, { ...metadata(path, stat), type: "symlink", link });
  } else {
    throw new TypeError("Unsupported tracked entry type");
  }
  for (const dir of dirs) source.entries.set(dir.path, dir);
}

function manifestEntry(entry: ArchiveEntryInput): Snapshot["manifest"][number] {
  if (entry.type !== "file") return { ...entry, size: 0 };
  const { data, ...meta } = entry;
  return { ...meta, size: data.length, sha256: digest(data) };
}

async function rootText(source: Source, name: string): Promise<string | undefined> {
  const entry = source.entries.get(name);
  if (entry?.type === "file") return wireText.decode(entry.data);
  const stat = await source.fs.lstat(source.root, name);
  if (stat === undefined) return undefined;
  if (stat.type !== "file") throw new TypeError("Version source is not a regular file");
  return wireText.decode(await source.fs.readFile(source.root, name));
}

function bunPin(pkg: string | undefined): string | undefined {
  if (pkg === undefined) return undefined;
  const value = decodeWireJson(pkg);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Invalid root package manifest");
  }
  if (!("packageManager" in value) || typeof value.packageManager !== "string") return undefined;
  return value.packageManager.startsWith("bun@") ? value.packageManager.slice(4) : undefined;
}

async function buildSnapshot(source: Source): Promise<Snapshot> {
  const entries = [...source.entries.values()].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
  );
  const { manifest } = SyncPlanRequestSchema.shape.args.parse({
    manifest: entries.map(manifestEntry),
  });
  const lockfile =
    manifest.find(({ path }) => path === "bun.lock") ??
    manifest.find(({ path }) => path === "bun.lockb");
  if (lockfile !== undefined && lockfile.type !== "file")
    throw new TypeError("Lockfile is not a regular file");
  const rawVersion =
    bunPin(await rootText(source, "package.json")) ??
    (await rootText(source, ".bun-version"))?.trim();
  const bunVersion =
    rawVersion === undefined
      ? undefined
      : PrepareRequestSchema.shape.args.shape.bun.parse(rawVersion);
  if (lockfile !== undefined && bunVersion === undefined) throw new TypeError("Missing Bun pin");
  return {
    manifest,
    entries,
    ...(lockfile !== undefined ? { lockfile: { digest: lockfile.sha256 } } : {}),
    ...(bunVersion === undefined ? {} : { bunVersion }),
  };
}

async function collect(
  fs: ClientFileSystem,
  root: string,
  tracked: ReadonlySet<string>,
  others: () => Promise<ReadonlySet<string>>,
  allowed: ReadonlySet<string>,
): Promise<Snapshot> {
  const source: Source = { fs, root, entries: new Map(), bytes: 0 };
  for (const path of tracked) await addEntry(source, path, true);
  if (allowed.size !== 0) {
    const candidates = await others();
    for (const path of allowed) {
      if (candidates.has(path) && !tracked.has(path)) await addEntry(source, path, false);
    }
  }
  return await buildSnapshot(source);
}

async function snapshot(
  fs: ClientFileSystem,
  git: string,
  root: string,
  untracked: readonly string[],
): Promise<Snapshot> {
  const allowed = untrackedSource(untracked);
  const tracked = new Set((await trackedPaths(git, root, ["--cached"])).filter(trackedSource));
  return await collect(
    fs,
    root,
    tracked,
    async () => new Set(await trackedPaths(git, root, ["--others", "--exclude-standard"])),
    allowed,
  );
}

function insideRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

function capturedPaths(paths: readonly string[], which: string): Set<string> {
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) {
    throw new TypeError(`Invalid captured ${which} inventory`);
  }
  for (const path of paths) pathParts(path);
  const unique = new Set(paths);
  if (unique.size !== paths.length) throw new TypeError(`Duplicate captured ${which} path`);
  return unique;
}

async function capturedSnapshot(
  fs: ClientFileSystem,
  captured: ClientCapturedSource,
  enrolledRoot: string,
  untracked: readonly string[],
): Promise<Snapshot> {
  const root = absolutePath(captured.root);
  if (insideRoot(root, enrolledRoot) || insideRoot(enrolledRoot, root)) {
    throw new TypeError("Captured source overlaps the enrolled worktree");
  }
  const trackedInventory = capturedPaths(captured.tracked, "tracked");
  const untrackedInventory = capturedPaths(captured.untracked, "untracked");
  for (const path of untrackedInventory) {
    if (trackedInventory.has(path)) {
      throw new TypeError("Captured path is both tracked and untracked");
    }
  }
  const tracked = new Set<string>();
  for (const path of trackedInventory) {
    if (trackedSource(path)) tracked.add(path);
  }
  const allowed = untrackedSource(untracked);
  return await collect(fs, root, tracked, () => Promise.resolve(untrackedInventory), allowed);
}

const empty = { snapshot: { manifest: [], entries: [] }, allowlistedExecEnv: {} };

export function createLocal(
  fs: ClientFileSystem,
  stateDir: string,
  git: string,
  captured?: ClientCapturedSource,
): RunClientDependencies["readLocal"] {
  return async (worktree) => {
    try {
      if ((await fs.lstat(stateDir, "remote-heavy.disabled")) !== undefined) {
        return { ...empty, client: "", repoKey: "", disabled: true, allowlisted: false };
      }
      const state = await readClientState(fs, stateDir);
      const root = absolutePath(worktree);
      const repo = state.repositories.find((entry) => entry.worktree === root);
      if (repo === undefined) {
        return { ...empty, client: state.client, repoKey: "", disabled: false, allowlisted: false };
      }
      return {
        client: state.client,
        repoKey: repo.repoKey,
        disabled: false,
        allowlisted: true,
        allowlistedExecEnv: state.execEnv,
        snapshot:
          captured === undefined
            ? await snapshot(fs, git, root, repo.untracked)
            : await capturedSnapshot(fs, captured, root, repo.untracked),
      };
    } catch {
      throw new DeferError("client_error");
    }
  };
}
