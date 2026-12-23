import { z } from "zod";

import { ExecTokenSchema } from "./claims.js";
import { hasNoCredentialContent, isDeniedFileBasename } from "./credential-policy.js";
import {
  BunVersion,
  FlavourSchema,
  NonnegativeInt,
  PositiveInt,
  ToolchainsSchema,
  unique,
} from "./kinds-and-classes.js";
import { Identifier, OpaqueCursor } from "./text.js";
import { type DataPlaneVerb, DataPlaneVerbSchema } from "./verbs.js";

export const RequestHeaderSchema = z.strictObject({
  verb: DataPlaneVerbSchema,
  execToken: z.string(),
  args: z.unknown().refine((value) => value !== undefined, "Missing arguments"),
});

function request<V extends z.ZodLiteral<DataPlaneVerb>, A extends z.ZodType>(
  verb: V,
  args: A,
): z.ZodObject<{ verb: V; execToken: typeof ExecTokenSchema; args: A }> {
  return z.strictObject({ verb, execToken: ExecTokenSchema, args });
}

export type Request<V extends DataPlaneVerb, Args = Record<string, never>> = z.infer<
  ReturnType<typeof request<z.ZodLiteral<V>, z.ZodType<Args>>>
>;

const empty = z.strictObject({});
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const CacheKeySchema = sha256;
export type CacheKey = z.infer<typeof CacheKeySchema>;
const permissionMask = NonnegativeInt.max(0o777);
const transferBytes = NonnegativeInt.max(536870912);
const maxInlineBytes = 1048576;
const nonnegative = z.number().nonnegative();

function isPathText(value: string): boolean {
  return !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
}

function isPosixText(value: string): boolean {
  return !value.includes("\\") && isPathText(value);
}

function isComponent(component: string): boolean {
  return component !== "" && component !== "." && component !== "..";
}

function isSourceComponent(component: string): boolean {
  const folded = component.toLowerCase();
  return folded !== ".git" && folded !== "node_modules";
}

function unmanagedSourcePath(value: string): boolean {
  return value.split("/").every(isSourceComponent);
}

const workspacePath = z
  .string()
  .refine(
    (value) => isPosixText(value) && value.split("/").every(isComponent),
    "Expected a workspace-relative path",
  );
const directoryBase = z.union([z.literal("."), workspacePath]);

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  for (const [index, byte] of left.entries()) {
    const other = right[index];
    if (other === undefined) {
      return 1;
    }
    if (byte !== other) {
      return byte - other;
    }
  }
  return left.length - right.length;
}

function sortedPaths(paths: readonly string[]): boolean {
  const encoder = new TextEncoder();
  let previous: Uint8Array | undefined;
  for (const path of paths) {
    const current = encoder.encode(path);
    if (previous !== undefined && compareBytes(previous, current) >= 0) {
      return false;
    }
    previous = current;
  }
  return true;
}

const inlineBase64 = z
  .base64()
  .max(Math.ceil(maxInlineBytes / 3) * 4)
  .pipe(
    z.string().refine((value) => {
      const bytes = atob(value);
      return (
        bytes.length <= maxInlineBytes && btoa(bytes) === value && hasNoCredentialContent(bytes)
      );
    }, "Expected canonical base64 within the inline limit and content policy"),
  );

export const HelloRequestSchema = request(z.literal(["hello", "version"]), empty);
export const HelloResponseSchema = z.strictObject({
  protocol: z.literal(3),
  contract: z.literal("v1"),
  flavour: FlavourSchema,
  toolchains: ToolchainsSchema,
  root: z
    .string()
    .refine(
      (value) => value.startsWith("/") && isPathText(value),
      "Expected an absolute sandbox path",
    ),
  verbs: z
    .array(DataPlaneVerbSchema)
    .refine(unique, "Duplicate advertised verb")
    .refine((verbs) => {
      const names = new Set(verbs);
      return names.has("hello") === names.has("version") && names.has("exec") === names.has("run");
    }, "Advertise both names of an aliased verb"),
});

export const ProbeRequestSchema = request(
  z.literal("probe"),
  z.strictObject({ bun: BunVersion.optional() }),
);
export const ProbeResponseSchema = z.strictObject({
  flavour: FlavourSchema,
  toolchains: ToolchainsSchema,
});

export const EntryMetadataSchema = z.strictObject({
  path: workspacePath,
  size: NonnegativeInt,
  mtime: NonnegativeInt,
  mode: permissionMask,
});

function stepLink(resolved: string[], component: string): boolean {
  if (component === "" || !isPosixText(component) || !isSourceComponent(component)) {
    return false;
  }
  if (component === "..") {
    return resolved.pop() !== undefined;
  }
  if (component !== ".") {
    resolved.push(component);
  }
  return true;
}

function nextLink(
  components: ArrayIterator<string>,
  resolved: string[],
  symlinks: ReadonlyMap<string, string>,
): { path: string; target: string } | false | undefined {
  for (const component of components) {
    if (!stepLink(resolved, component)) {
      return false;
    }
    if (!isComponent(component)) {
      continue;
    }
    const path = resolved.join("/");
    const target = symlinks.get(path);
    if (target !== undefined) {
      return { path, target };
    }
  }
  return undefined;
}

function linkFrame(
  path: string,
  target: string,
): { path: string; components: ArrayIterator<string> } {
  return { path, components: target.split("/").values() };
}

function followLink(
  path: string,
  target: string,
  symlinks: ReadonlyMap<string, string>,
  completed: Map<string, readonly string[]>,
): boolean {
  // Use an explicit stack so a valid chain is not limited by the JavaScript call stack.
  const active = new Set([path]);
  const stack = [linkFrame(path, target)];
  let resolved = path.split("/").slice(0, -1);
  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const next = nextLink(frame.components, resolved, symlinks);
    if (next === false) {
      return false;
    }
    if (next === undefined) {
      completed.set(frame.path, resolved);
      resolved = [...resolved];
      active.delete(frame.path);
      stack.pop();
      continue;
    }
    if (active.has(next.path)) {
      return false;
    }
    const cached = completed.get(next.path);
    if (cached !== undefined) {
      resolved = [...cached];
      continue;
    }
    resolved.pop();
    active.add(next.path);
    stack.push(linkFrame(next.path, next.target));
  }
  return true;
}

const regularFilePath = workspacePath.refine(
  (path) => !isDeniedFileBasename(path),
  "Denied regular filename",
);
const observedFile = EntryMetadataSchema.extend({ type: z.literal("file"), sha256 });
const directoryEntry = EntryMetadataSchema.extend({
  type: z.literal("directory"),
  size: z.literal(0),
});
const symlinkEntry = EntryMetadataSchema.extend({
  type: z.literal("symlink"),
  size: z.literal(0),
  link: z.string(),
});
const manifestEntry = z.discriminatedUnion("type", [
  observedFile.extend({ path: regularFilePath }),
  directoryEntry,
  symlinkEntry,
]);

const noSymlinks: ReadonlyMap<string, string> = new Map();
export const ManifestEntrySchema = manifestEntry.refine(
  (entry) => entry.type !== "symlink" || followLink(entry.path, entry.link, noSymlinks, new Map()),
  "Unsafe symlink target",
);

function validManifest(entries: readonly z.infer<typeof ManifestEntrySchema>[]): boolean {
  const byPath = new Map(entries.map(({ path, type }) => [path, type]));
  return (
    byPath.size === entries.length &&
    entries.every(({ path }) => {
      const parent = path.slice(0, path.lastIndexOf("/"));
      return (
        unmanagedSourcePath(path) && (!path.includes("/") || byPath.get(parent) === "directory")
      );
    })
  );
}

function confinedManifestLinks(entries: readonly z.infer<typeof manifestEntry>[]): boolean {
  const symlinks = new Map(
    entries.flatMap((entry) => (entry.type === "symlink" ? [[entry.path, entry.link]] : [])),
  );
  const completed = new Map<string, readonly string[]>();
  for (const [path, target] of symlinks) {
    if (!completed.has(path) && !followLink(path, target, symlinks, completed)) {
      return false;
    }
  }
  return true;
}

const workspaceInspection = z
  .array(z.discriminatedUnion("type", [observedFile, directoryEntry, symlinkEntry]))
  .refine(validManifest, "Expected unique source paths with directory parents")
  .refine(confinedManifestLinks, "Unsafe symlink target");

/** Inspections may include stale denied regular files so planning can remove them. */
export function parseWorkspaceInspection(value: unknown): ManifestEntry[] | undefined {
  return workspaceInspection.safeParse(value).data;
}

export const SyncPlanRequestSchema = request(
  z.literal("sync-plan"),
  z.strictObject({
    manifest: z
      .array(manifestEntry)
      .refine(validManifest, "Expected unique source paths with directory parents")
      // The full manifest validates every regular entry, including the final file reached by a link.
      .refine(confinedManifestLinks, "Unsafe symlink target"),
  }),
);
const syncPlanWireArgs = z.strictObject({ manifest: z.array(z.unknown()) });
export function parseSyncPlanWireArgs(
  value: unknown,
): z.infer<typeof syncPlanWireArgs> | undefined {
  return syncPlanWireArgs.safeParse(value).data;
}
const sourcePaths = z
  .array(workspacePath.refine(unmanagedSourcePath, "Managed path"))
  .refine(sortedPaths, "Expected UTF-8 byte order");
export const SyncPlanResponseSchema = z.strictObject({
  planId: Identifier,
  need: sourcePaths,
  remove: sourcePaths,
});
const syncApplyWireArgs = z.strictObject({
  planId: Identifier,
  bytes: NonnegativeInt,
});
export function parseSyncApplyWireArgs(
  value: unknown,
): z.infer<typeof syncApplyWireArgs> | undefined {
  return syncApplyWireArgs.safeParse(value).data;
}
export const SyncApplyRequestSchema = request(
  z.literal("sync-apply"),
  syncApplyWireArgs.extend({ bytes: transferBytes }),
);
export const SyncApplyResponseSchema = z.strictObject({
  applied: NonnegativeInt,
  bytes: transferBytes,
});

export const GitOidSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const PrepareRequestSchema = request(
  z.literal("prepare"),
  z.strictObject({
    lockfileDigest: sha256,
    bun: BunVersion,
    gitContext: z.strictObject({ head: GitOidSchema, dirty: z.boolean() }).nullable(),
  }),
);
export const PrepareResponseSchema = z.strictObject({
  cacheKey: CacheKeySchema,
  hit: z.boolean(),
  secs: nonnegative,
});

const childText = z
  .string()
  .refine((value) => !value.includes("\0"), "Unexpected NUL in command data")
  .refine(hasNoCredentialContent, "Credential content in command data");
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Policy needs every own key; copying through a Zod record drops the prototype setter name.
const wireEnv = z.custom<Record<string, string>>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every(([key, text]) => envName.test(key) && typeof text === "string"),
);
const execWireArgs = z.strictObject({
  execId: OpaqueCursor,
  argv: z
    .tuple([z.string().min(1)], z.string())
    .refine((argv) => argv.every((arg) => !arg.includes("\0")), "Unexpected NUL in argv"),
  cwd: directoryBase,
  env: wireEnv,
  timeoutS: PositiveInt,
  outputMaxBytes: PositiveInt,
  stdin: z.string().nullable(),
});
export function parseExecWireArgs(value: unknown): z.infer<typeof execWireArgs> | undefined {
  return execWireArgs.safeParse(value).data;
}
export const ExecArgsSchema = execWireArgs.omit({ stdin: true }).extend({
  argv: z.tuple([childText.min(1)], childText),
  cwd: directoryBase.refine(hasNoCredentialContent, "Credential content in cwd"),
  env: z.record(z.string().regex(envName), childText),
});

export const ExecRequestSchema = request(
  z.literal(["exec", "run"]),
  ExecArgsSchema.extend({
    stdin: inlineBase64.nullable(),
  }),
);
export const AttachRequestSchema = request(
  z.literal("attach"),
  ExecArgsSchema.extend({
    io: z.discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("stdio") }),
      z.strictObject({ mode: z.literal("pty"), cols: PositiveInt, rows: PositiveInt }),
    ]),
  }),
);
export const StreamResultSchema = z
  .strictObject({
    rc: NonnegativeInt.max(255),
    secs: nonnegative,
    cpuS: nonnegative,
    peakRssKiB: NonnegativeInt,
    timedOut: z.boolean(),
  })
  .refine(({ rc, timedOut }) => !timedOut || rc === 124, "A node timeout must exit 124");

export const SignalRequestSchema = request(
  z.literal("signal"),
  z.strictObject({
    execId: OpaqueCursor,
    sig: z.enum(["SIGINT", "SIGTERM", "SIGKILL"]),
  }),
);
export const SignalResponseSchema = z.strictObject({ signalled: z.boolean() });

export const GitInRequestSchema = request(
  z.literal("git-in"),
  z.strictObject({
    head: GitOidSchema,
    bytes: transferBytes,
  }),
);
export const GitInResponseSchema = z.strictObject({ head: GitOidSchema });
export const SyncOutRequestSchema = request(
  z.literal("sync-out"),
  z.strictObject({ since: GitOidSchema }),
);
export const WriteBackRefusalSchema = z.strictObject({
  path: workspacePath.optional(),
  reason: z.enum(["denied-path", "unsafe-entry", "secret-content"]),
});
const base = GitOidSchema;
export const SyncOutResponseSchema = z.discriminatedUnion("format", [
  z.strictObject({
    format: z.literal("git-bundle"),
    base,
    head: GitOidSchema,
    bytes: transferBytes,
  }),
  z.strictObject({ format: z.literal("git-patch"), base, bytes: transferBytes }),
  z.strictObject({ format: z.literal("none"), base, bytes: z.literal(0) }),
  z.strictObject({
    format: z.literal("refused"),
    base,
    bytes: z.literal(0),
    refused: z.tuple([WriteBackRefusalSchema], WriteBackRefusalSchema),
  }),
]);

const globPattern = z
  .string()
  .refine(
    (value) => value.split("/").every((part) => part === "**" || !part.includes("**")),
    "Double star must occupy an entire glob component",
  );
export const FsRequestSchema = request(
  z.literal("fs"),
  z.discriminatedUnion("op", [
    z.strictObject({ op: z.literal("read"), path: regularFilePath }),
    z.strictObject({ op: z.literal("stat"), path: workspacePath }),
    z.strictObject({ op: z.literal("list"), path: directoryBase }),
    z.strictObject({
      op: z.literal("write"),
      path: regularFilePath.refine(unmanagedSourcePath, "Managed path"),
      data: inlineBase64,
      mode: permissionMask.optional(),
    }),
    z.strictObject({ op: z.literal("glob"), path: directoryBase, pattern: globPattern }),
  ]),
);
export const FsResponseSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("read"), data: inlineBase64 }),
  z.strictObject({ op: z.literal("write"), bytes: NonnegativeInt.max(maxInlineBytes) }),
  z.strictObject({
    op: z.literal("stat"),
    entry: ManifestEntrySchema,
  }),
  z.strictObject({
    op: z.literal(["list", "glob"]),
    paths: z.array(workspacePath).refine(sortedPaths, "Expected UTF-8 byte order"),
  }),
]);

export const GcRequestSchema = request(z.literal("gc"), empty);
export const GcResponseSchema = z.strictObject({
  removed: NonnegativeInt,
  bytes: NonnegativeInt,
  inodes: NonnegativeInt,
});

export const DataPlaneRequestSchema = z.discriminatedUnion("verb", [
  HelloRequestSchema,
  ProbeRequestSchema,
  SyncPlanRequestSchema,
  SyncApplyRequestSchema,
  PrepareRequestSchema,
  ExecRequestSchema,
  AttachRequestSchema,
  SignalRequestSchema,
  GitInRequestSchema,
  SyncOutRequestSchema,
  FsRequestSchema,
  GcRequestSchema,
]);

export type RequestHeader = z.infer<typeof RequestHeaderSchema>;
export type HelloRequest = z.infer<typeof HelloRequestSchema>;
export type HelloResponse = z.infer<typeof HelloResponseSchema>;
export type ProbeRequest = z.infer<typeof ProbeRequestSchema>;
export type ProbeResponse = z.infer<typeof ProbeResponseSchema>;
export type EntryMetadata = z.infer<typeof EntryMetadataSchema>;
export type ManifestEntry = z.infer<typeof ManifestEntrySchema>;
export type SyncPlanRequest = z.infer<typeof SyncPlanRequestSchema>;
export type SyncPlanResponse = z.infer<typeof SyncPlanResponseSchema>;
export type SyncApplyRequest = z.infer<typeof SyncApplyRequestSchema>;
export type SyncApplyResponse = z.infer<typeof SyncApplyResponseSchema>;
export type GitOid = z.infer<typeof GitOidSchema>;
export type PrepareRequest = z.infer<typeof PrepareRequestSchema>;
export type PrepareResponse = z.infer<typeof PrepareResponseSchema>;
export type ExecArgs = z.infer<typeof ExecArgsSchema>;
export type ExecRequest = z.infer<typeof ExecRequestSchema>;
export type AttachRequest = z.infer<typeof AttachRequestSchema>;
export type StreamResult = z.infer<typeof StreamResultSchema>;
export type SignalRequest = z.infer<typeof SignalRequestSchema>;
export type SignalResponse = z.infer<typeof SignalResponseSchema>;
export type GitInRequest = z.infer<typeof GitInRequestSchema>;
export type GitInResponse = z.infer<typeof GitInResponseSchema>;
export type SyncOutRequest = z.infer<typeof SyncOutRequestSchema>;
export type WriteBackRefusal = z.infer<typeof WriteBackRefusalSchema>;
export type SyncOutResponse = z.infer<typeof SyncOutResponseSchema>;
export type FsRequest = z.infer<typeof FsRequestSchema>;
export type FsResponse = z.infer<typeof FsResponseSchema>;
export type GcRequest = z.infer<typeof GcRequestSchema>;
export type GcResponse = z.infer<typeof GcResponseSchema>;
export type DataPlaneRequest = z.infer<typeof DataPlaneRequestSchema>;
