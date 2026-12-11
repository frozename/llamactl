import {
  EntryMetadataSchema,
  isDeniedFileBasename,
  MAX_TRANSFER_BYTES,
  SyncPlanResponseSchema,
} from "@cell/contract";
import {
  type ArchiveEntry,
  type IsolationLeaseOptions,
  paxMilliseconds,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
} from "@cell/executor";

export type RemainingStorage = NonNullable<IsolationLeaseOptions["workspaceStorageRemaining"]>;

export type InstallEntry = {
  readonly path: string;
  readonly mode: number;
  readonly mtime: number;
  readonly size: number;
} & (
  | { readonly type: "file" }
  | { readonly type: "directory" }
  | { readonly type: "symlink"; readonly link: string }
);

export interface WorkspaceBatch {
  readonly remove: readonly string[];
  readonly install: readonly InstallEntry[];
  readonly bytes: number;
}

export interface WorkspaceUpload {
  readonly remove: readonly string[];
  readonly install: readonly { readonly entry: InstallEntry; readonly data: Uint8Array }[];
  readonly bytes: number;
}

export const batchExit = { reject: 20, quota: 21, cancelled: 22, unavailable: 23, unproven: 25 };
export const maxBatchEntries = 100_000;
export const maxHeaderBytes = 32 * 1024 * 1024;
export const publicationPermitByte = 1;
export const stagingReadyByte = 2;

function comparePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function validPaths(paths: readonly string[]): boolean {
  return SyncPlanResponseSchema.shape.remove.safeParse([...paths].sort(comparePaths)).success;
}

function isAllowedLinkTarget(path: string, link: string): boolean {
  if (link.includes("\0") || /[\\\uD800-\uDFFF]/u.test(link)) return false;
  let depth = path.split("/").length - 1;
  for (const part of link.split("/")) {
    if (part === "" || part.toLowerCase() === ".git" || part.toLowerCase() === "node_modules")
      return false;
    depth += part === ".." ? -1 : part === "." ? 0 : 1;
    if (depth < 0) return false;
  }
  // WorkspaceSync checks transitive links using the complete desired tree.
  return true;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function installEntry(value: unknown): InstallEntry {
  if (!record(value)) throw new SyncReject();
  const { path, size, mtime, mode, type, link } = value;
  const parsed = EntryMetadataSchema.safeParse({ path, size, mtime, mode });
  if (!parsed.success) throw new SyncReject();
  if (type === "file" && !isDeniedFileBasename(parsed.data.path) && Object.keys(value).length === 5)
    return { ...parsed.data, type };
  if (size !== 0) throw new SyncReject();
  if (type === "directory" && Object.keys(value).length === 5) return { ...parsed.data, type };
  if (
    type === "symlink" &&
    Object.keys(value).length === 6 &&
    typeof link === "string" &&
    isAllowedLinkTarget(parsed.data.path, link)
  )
    return { ...parsed.data, type, link };
  throw new SyncReject();
}

function timestamp(value: string): number {
  try {
    return Number(paxMilliseconds(value));
  } catch {
    throw new SyncReject();
  }
}

function metadata(entry: ArchiveEntry): InstallEntry {
  if (entry.sparse || entry.data.byteLength !== entry.size) throw new SyncReject();
  const fields = {
    path: entry.path,
    size: entry.size,
    mtime: timestamp(entry.mtime),
    mode: entry.type === "symlink" ? 0 : entry.mode,
    type: entry.type,
  };
  return installEntry(entry.type === "symlink" ? { ...fields, link: entry.link } : fields);
}

export function workspaceUpload(
  paths: readonly string[],
  entries: readonly ArchiveEntry[],
  remaining: RemainingStorage,
): WorkspaceUpload {
  if (paths.length > maxBatchEntries || entries.length > maxBatchEntries) throw new SyncQuota();
  if (!validPaths(paths)) throw new SyncReject();
  if (entries.length === 0) return { remove: [...paths], install: [], bytes: 0 };
  const budget = remaining();
  if (
    !Number.isSafeInteger(budget.entries) ||
    budget.entries < 0 ||
    !Number.isSafeInteger(budget.bytes) ||
    budget.bytes < 0
  )
    throw new SyncUnavailable("invalid workspace storage budget");
  const install = entries.map((source) => ({ entry: metadata(source), data: source.data }));
  const bytes = install.reduce((total, { entry }) => total + entry.size, 0);
  if (entries.length > budget.entries || bytes > Math.min(budget.bytes, MAX_TRANSFER_BYTES))
    throw new SyncQuota();
  if (!validPaths(install.map(({ entry }) => entry.path))) throw new SyncReject();
  return { remove: [...paths], install, bytes };
}

export function parseBatch(value: unknown): WorkspaceBatch {
  if (
    !record(value) ||
    Object.keys(value).length !== 3 ||
    !Array.isArray(value["remove"]) ||
    !Array.isArray(value["install"]) ||
    value["remove"].length > maxBatchEntries ||
    value["install"].length > maxBatchEntries
  )
    throw new SyncReject();
  const remove: unknown[] = value["remove"];
  const raw: unknown[] = value["install"];
  if (!remove.every((path): path is string => typeof path === "string") || !validPaths(remove))
    throw new SyncReject();
  const install = raw.map(installEntry);
  const bytes = install.reduce((total, entry) => total + entry.size, 0);
  if (
    bytes > MAX_TRANSFER_BYTES ||
    bytes !== value["bytes"] ||
    !validPaths(install.map(({ path }) => path))
  )
    throw new SyncReject();
  return { remove: remove.sort((a, b) => comparePaths(b, a)), install, bytes };
}

export function frameLength(size: number): Uint8Array {
  const frame = new Uint8Array(4);
  new DataView(frame.buffer).setUint32(0, size);
  return frame;
}
