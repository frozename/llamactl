// Deny-by-default read-only console procedures and the fenced serverStop mutation.

import type { AnyProcedure, CreateRouterOptions } from "@trpc/server/unstable-core-do-not-import";

import { RESIDENCY_STATES } from "@llamactl/core/residency/lifecycle";
import { initTRPC, TRPCError } from "@trpc/server";
import { createCallerFactory } from "@trpc/server/unstable-core-do-not-import";
import { z } from "zod";

import { loadWorkloadByNameAny } from "../workload/store.js";
import { redactDeep } from "./redact.js";

export type ConsoleProcedureType = "query" | "mutation" | "subscription";

export type ConsoleLookupWorkload = (name: string) => unknown;

export interface ConsolePrecheckDeps {
  lookupWorkload: ConsoleLookupWorkload;
}

export interface ConsoleAllowlistEntry {
  type: ConsoleProcedureType;
  project: (out: unknown) => unknown;
  precheck?: (
    ctx: { node: string | null },
    input: unknown,
    deps: ConsolePrecheckDeps,
  ) => Promise<void>;
}

const REDACTED = "[redacted]";
const ENV_SECRET_KEY = /(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i;
const SECRET_FLAG_NAME = /(?:api[-_]?key|token|secret|password)/i;
const LINE_SECRET_FLAG =
  /(-{1,2}(?:hft|[^\s=]*(?:api[-_]?key|token|secret|password)[^\s=]*))([=\s])(?:\S+)/gi;
const ARGV_KEYS = new Set(["extraArgs", "args", "cmdline"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const serverStopInput = z.object({
  workload: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  graceSeconds: z.number().int().positive().max(60).optional(),
});

export function defaultLookupWorkload(name: string): unknown {
  try {
    return loadWorkloadByNameAny(name);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("workload manifest not found")) return null;
    throw err;
  }
}

// eslint-disable-next-line @typescript-eslint/require-await -- the lookup seam is sync today; the async signature is the precheck contract.
export async function serverStopPrecheck(
  ctx: { node: string | null },
  input: unknown,
  { lookupWorkload }: ConsolePrecheckDeps,
): Promise<void> {
  const parsed = serverStopInput.safeParse(input);
  if (!parsed.success) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "bad_input" });
  }
  let manifest: unknown;
  try {
    manifest = lookupWorkload(parsed.data.workload);
  } catch {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "workload_lookup_failed" });
  }
  if (manifest === null || manifest === undefined) {
    throw new TRPCError({ code: "NOT_FOUND", message: "workload_not_found" });
  }
  if (!isRecord(manifest) || manifest["kind"] !== "ModelRun") {
    throw new TRPCError({ code: "CONFLICT", message: "unsupported_workload_kind" });
  }
  const spec = isRecord(manifest["spec"]) ? manifest["spec"] : undefined;
  if (ctx.node === null || spec?.["node"] !== ctx.node) {
    throw new TRPCError({ code: "CONFLICT", message: "workload_node_mismatch" });
  }
  const workers = spec["workers"];
  if (Array.isArray(workers) && workers.length > 0) {
    throw new TRPCError({ code: "CONFLICT", message: "multi_node_workload" });
  }
}

function maskEnvSecrets(value: unknown): unknown {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(maskEnvSecrets);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] =
        ENV_SECRET_KEY.test(key) && typeof inner === "string" && inner !== ""
          ? REDACTED
          : maskEnvSecrets(inner);
    }
    return out;
  }
  return value;
}

function maskEnvRecord(env: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(env)) {
    out[key] = inner === "" || inner === null || inner === undefined ? inner : REDACTED;
  }
  return out;
}

function maskCliEnv(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskCliEnv);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (key === "cli" && Array.isArray(inner)) {
        out[key] = inner.map((entry) =>
          isRecord(entry) && isRecord(entry["env"])
            ? { ...entry, env: maskEnvRecord(entry["env"]) }
            : maskCliEnv(entry),
        );
      } else {
        out[key] = maskCliEnv(inner);
      }
    }
    return out;
  }
  return value;
}

function isSecretFlag(token: string): boolean {
  const name = token.replace(/^-+/, "");
  return name === "hft" || SECRET_FLAG_NAME.test(name);
}

function maskArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    const eq = token.indexOf("=");
    if (eq > 0 && isSecretFlag(token.slice(0, eq))) {
      out.push(`${token.slice(0, eq)}=${REDACTED}`);
      continue;
    }
    out.push(token);
    if (isSecretFlag(token)) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        out.push(REDACTED);
        i += 1;
      }
    }
  }
  return out;
}

function maskArgvArrays(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskArgvArrays);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] =
        ARGV_KEYS.has(key) && Array.isArray(inner) && inner.every((v) => typeof v === "string")
          ? maskArgv(inner)
          : maskArgvArrays(inner);
    }
    return out;
  }
  return value;
}

function maskLineSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replaceAll(
      LINE_SECRET_FLAG,
      (_m, flag: string, sep: string) => `${flag}${sep}${REDACTED}`,
    );
  }
  if (Array.isArray(value)) return value.map(maskLineSecrets);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) out[key] = maskLineSecrets(inner);
    return out;
  }
  return value;
}

const residencyDisplayId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
// Eviction operation ids are `evict:<victim>:<replacement>:<uuid>` (eviction-operation.ts).
const residencyOperationId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const residencyTimestampMs = z.number().nonnegative().optional().catch(undefined);
// Part of #284: per-workload in-flight request leases and queued waiters, so the console
// can show a busy Ready/Draining row; a bad or missing count drops only that key.
const residencyLeaseCount = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .optional()
  .catch(undefined);

// A row whose id is not display-safe, or whose state is unknown, is dropped on its own,
// so one keep-alive rel-keyed lifecycle row or one bad operation row no longer blanks
// the console's whole residency status (#284).
function displayRows<T extends z.ZodType>(
  row: T,
): z.ZodPipe<z.ZodArray<z.ZodUnknown>, z.ZodTransform<z.output<T>[], unknown[]>> {
  return z.array(z.unknown()).transform((rows) =>
    rows.flatMap((r): z.output<T>[] => {
      const p = row.safeParse(r);
      return p.success ? [p.data] : [];
    }),
  );
}

const servingProcess = z.literal("serving-process");
const consoleResidencyStatus = z.object({
  node: residencyDisplayId,
  lifecycle: z
    .discriminatedUnion("status", [
      z.object({ scope: servingProcess, status: z.literal("unavailable") }),
      z.object({
        scope: servingProcess,
        status: z.literal("available"),
        workloads: displayRows(
          z.object({ model: residencyDisplayId, state: z.enum(RESIDENCY_STATES) }),
        ),
      }),
    ])
    .optional(),
  leases: z
    .discriminatedUnion("status", [
      z.object({ scope: servingProcess, status: z.literal("unavailable") }),
      z.object({
        scope: servingProcess,
        status: z.literal("available"),
        workloads: z.array(
          z.object({
            workload: residencyDisplayId,
            phase: z.enum(["open", "draining", "unloaded"]),
            activeLeaseCount: residencyLeaseCount,
            waiters: residencyLeaseCount,
          }),
        ),
      }),
    ])
    .optional(),
  managed: z
    .object({
      ownerNodeId: residencyDisplayId,
      ledger: z.enum(["available", "unavailable"]),
      profile: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("selected"), profile: z.string().min(1) }),
        z.object({ kind: z.enum(["unselected", "switching", "unknown"]) }),
      ]),
      budgetGiB: z.number().nonnegative().nullable(),
      claims: z.array(
        z.object({
          workload: residencyDisplayId,
          kind: z.enum(["ModelRun", "ModelHost"]).nullable(),
          state: z.enum(["pending", "resident", "uncertain"]),
          allocationGiB: z.number().nonnegative(),
          inferenceHold: z.enum(["clear", "current", "prior", "unknown"]).optional(),
        }),
      ),
      execution: z
        .array(
          z.object({
            group: z.string().min(1),
            executing: z.number().int().nonnegative(),
            queued: z.number().int().nonnegative(),
            oldestQueuedWaitMs: z.number().nonnegative().optional(),
            fenced: z.boolean(),
            fenceReason: z.string().min(1).optional(),
            fenceWorkload: residencyDisplayId.optional(),
            fenceDurationMs: z.number().nonnegative().optional(),
            fenceBytesReceived: z.number().nonnegative().optional(),
          }),
        )
        .nullable(),
    })
    .optional(),
  store: z
    .object({
      scope: servingProcess,
      present: z.boolean(),
      // Part of #284: an unreadable store's error reaches the console
      // (residencyStoreNotice in packages/app/src/console/workloads-scope.ts)
      // with the store path, every occurrence of its ancestor directories
      // (with the rest of that path token) and every other absolute path
      // token redacted, so an unreadable store no longer looks idle. A path
      // token starts at any `/` not preceded by a letter or digit, so text
      // such as `MB /s` is over-redacted by design (fail closed). Known
      // limit: a child segment with a space below an ancestor (e.g.
      // `/Users/Jane Doe/My Models/x`) leaks the text after that space
      // (`Models/x`); the home name itself stays redacted.
      error: z.string().min(1).optional().catch(undefined),
      nonterminal: displayRows(
        z.object({
          operationId: residencyOperationId,
          phase: z.enum(["pending", "committed"]),
          createdAtMs: residencyTimestampMs,
          updatedAtMs: residencyTimestampMs,
        }),
      ).optional(),
    })
    .optional(),
  omlxNative: z
    .object({
      scope: servingProcess,
      workloads: z.array(
        z.object({
          workload: residencyDisplayId,
          mode: z.enum(["native", "process-fallback", "unknown"]),
          modelState: z.enum(["discovered", "loading", "loaded", "missing", "unknown"]).optional(),
          servingState: z.enum(["resident", "ready", "busy"]).optional(),
        }),
      ),
    })
    .optional(),
});

// A path token ends at whitespace or one of these closing/punctuation chars,
// so paths wrapped in brackets, backticks, angle brackets, braces, parens or
// quotes, or followed by `,` or `;`, are cut at the wrapper.
const PATH_END_CHARS = "\\s\\]`>})'\",;";
const PATH_END = new RegExp(`[${PATH_END_CHARS}]`);

// Any `/` (or `~/`) not preceded by a letter or digit starts a path token, so
// `[`, backtick, `<`, `{`, `(`, quotes, `=` and `:` all start one while `I/O`
// does not. This fails closed: unit text such as `MB /s` is redacted too.
const ABSOLUTE_PATH_TOKEN = new RegExp(`(?<![A-Za-z0-9])~?/[^${PATH_END_CHARS}]+`, "g");

// A path token that ends right where an ancestor occurrence starts, e.g. the
// `/private` in `/private/Users/Jane Doe/x`.
const PATH_TOKEN_BEFORE = new RegExp(`(?<![A-Za-z0-9])~?/[^${PATH_END_CHARS}]*$`);

// Plain one-segment ancestors (`/`, `/Users`, `/tmp`) are never matched as
// exact strings; ABSOLUTE_PATH_TOKEN still covers them. A one-segment
// ancestor containing whitespace or a PATH_END char (`/Jane Doe`) is, since
// ABSOLUTE_PATH_TOKEN would cut it short.
const MIN_ANCESTOR_SEGMENTS = 2;

// Replaces every occurrence of `ancestor`, wherever it appears (no start
// boundary), together with the rest of its path token: anything after it up
// to whitespace or a PATH_END char, and a path token directly before it (so
// `/private/Users/Jane Doe/x` becomes one `[redacted]`). A sibling sharing
// only a name prefix (`residency2/x`) or a path below it is therefore
// redacted whole, and trailing `.`/`;`/`]` punctuation after a bare ancestor
// is handled.
function redactAncestorTokens(error: string, ancestor: string): string {
  let out = "";
  let from = 0;
  for (let at = error.indexOf(ancestor); at !== -1; at = error.indexOf(ancestor, from)) {
    let end = at + ancestor.length;
    while (end < error.length && !PATH_END.test(error.charAt(end))) end++;
    const before = PATH_TOKEN_BEFORE.exec(error.slice(from, at));
    const start = before === null ? at : from + before.index;
    out += error.slice(from, start) + REDACTED;
    from = end;
  }
  return out + error.slice(from);
}

// The store path's ancestor directories, longest first. Matched as exact
// strings they cover paths with spaces, commas or other PATH_END chars that
// ABSOLUTE_PATH_TOKEN would cut short (e.g. `/Users/Jane Doe/.llamactl`).
function storePathAncestors(storePath: string): string[] {
  if (!storePath.startsWith("/")) return [];
  const segments = storePath.split("/");
  const ancestors: string[] = [];
  for (let end = segments.length - 1; end > MIN_ANCESTOR_SEGMENTS; end--) {
    ancestors.push(segments.slice(0, end).join("/"));
  }
  const first = segments[1];
  if (segments.length > MIN_ANCESTOR_SEGMENTS && first !== undefined && PATH_END.test(first)) {
    ancestors.push(`/${first}`);
  }
  return ancestors;
}

function redactStoreError(error: string, storePath: string | undefined): string {
  if (storePath !== undefined && storePath !== "") {
    error = error.replaceAll(storePath, REDACTED);
    for (const ancestor of storePathAncestors(storePath)) {
      error = redactAncestorTokens(error, ancestor);
    }
  }
  return error.replaceAll(ABSOLUTE_PATH_TOKEN, REDACTED);
}

function projectResidencyStatus(out: unknown): unknown {
  // The store's own path never survives parsing; capture it first so the
  // read error can be redacted against it (#284).
  let storePath: string | undefined;
  if (isRecord(out) && isRecord(out["store"]) && typeof out["store"]["path"] === "string") {
    storePath = out["store"]["path"];
  }
  const parsed = consoleResidencyStatus.safeParse(out);
  if (!parsed.success) return null;
  const data = parsed.data;
  const store = data.store;
  if (store !== undefined) {
    if (typeof store.error === "string") {
      store.error = redactStoreError(store.error, storePath);
    } else {
      delete store.error;
    }
  }
  return redactDeep(data);
}

export const CONSOLE_ALLOWLIST: Record<string, ConsoleAllowlistEntry> = {
  benchHistory: {
    project: (out) =>
      redactDeep(
        Array.isArray(out)
          ? out.filter(isRecord).map((row) => ({
              updated_at: row["updated_at"],
              rel: row["rel"],
              gen_ts: row["gen_ts"],
              prompt_ts: row["prompt_ts"],
            }))
          : [],
      ),
    type: "query",
  },
  benchSchedulerStatus: {
    project: (out) => (isRecord(out) ? { inflight: out["inflight"] === true } : null),
    type: "query",
  },
  fleetSnapshot: {
    project: redactDeep,
    type: "query",
  },
  inferenceObservations: {
    project: redactDeep,
    type: "query",
  },
  env: {
    project: (out) => redactDeep(maskEnvSecrets(out)),
    type: "query",
  },
  nodeFacts: {
    project: (out) => redactDeep(out),
    type: "query",
  },
  nodeList: {
    project: (out) => redactDeep(maskCliEnv(out)),
    type: "query",
  },
  nodeTest: {
    project: (out) => redactDeep(maskCliEnv(out)),
    type: "query",
  },
  residencyStatus: {
    precheck: ({ node }, input) => {
      if (node === null || !isRecord(input) || input["node"] !== node) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "residency status must use the console node",
        });
      }
      if (input["includeGenerations"] === true) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "native generation capture requires the owner's operator endpoint",
        });
      }
      return Promise.resolve();
    },
    project: projectResidencyStatus,
    type: "query",
  },
  serverLogs: {
    project: (out) => redactDeep(maskLineSecrets(out)),
    type: "subscription",
  },
  serverStatus: {
    // The agent sends GET /health to a supplied endpoint and runs a listener
    // lookup on it, so a console-chosen host:port would turn this read into a
    // reachability probe. Console reads resolve the endpoint on the agent.
    precheck: (_ctx, input) => {
      if (isRecord(input) && input["endpoint"] !== undefined) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "a serverStatus probe endpoint requires the owner's operator endpoint",
        });
      }
      return Promise.resolve();
    },
    project: (out) => redactDeep(maskArgvArrays(out)),
    type: "query",
  },
  serverStop: {
    precheck: serverStopPrecheck,
    project: (out) => out,
    type: "mutation",
  },
  workloadDescribe: {
    project: (out) => redactDeep(maskArgvArrays(out)),
    type: "query",
  },
  workloadList: {
    project: (out) => redactDeep(maskArgvArrays(out)),
    type: "query",
  },
  workloadsDir: {
    project: (out) => redactDeep(out),
    type: "query",
  },
};

const t = initTRPC.context<{ node: string | null }>().create({
  isDev: false,
  sse: { ping: { enabled: true, intervalMs: 10_000 } },
});

type BackendCaller = Record<string, ((input: unknown) => unknown) | undefined>;
type BackendCallerFactory = (
  ctx: { node: string | null },
  opts?: { signal?: AbortSignal },
) => BackendCaller;

const makeBackendCaller = createCallerFactory() as unknown as (
  backend: unknown,
) => BackendCallerFactory;

function backendCaller(
  backend: unknown,
  ctx: { node: string | null },
  signal: AbortSignal | undefined,
): BackendCaller {
  return makeBackendCaller(backend)({ node: ctx.node }, signal === undefined ? {} : { signal });
}

function wrapQuery(
  backend: unknown,
  name: string,
  entry: ConsoleAllowlistEntry,
  deps: ConsolePrecheckDeps,
): AnyProcedure {
  return t.procedure.input(z.unknown()).query(async ({ ctx, input, signal }) => {
    await entry.precheck?.(ctx, input, deps);
    const procedure = backendCaller(backend, ctx, signal)[name];
    if (procedure === undefined) throw new Error(`Console backend has no procedure ${name}`);
    return entry.project(await procedure(input));
  }) as AnyProcedure;
}

function wrapMutation(
  backend: unknown,
  name: string,
  entry: ConsoleAllowlistEntry,
  deps: ConsolePrecheckDeps,
): AnyProcedure {
  return t.procedure.input(z.unknown()).mutation(async ({ ctx, input, signal }) => {
    await entry.precheck?.(ctx, input, deps);
    const procedure = backendCaller(backend, ctx, signal)[name];
    if (procedure === undefined) throw new Error(`Console backend has no procedure ${name}`);
    return entry.project(await procedure(input));
  }) as AnyProcedure;
}

function wrapSubscription(
  backend: unknown,
  name: string,
  entry: ConsoleAllowlistEntry,
  deps: ConsolePrecheckDeps,
): AnyProcedure {
  return t.procedure.input(z.unknown()).subscription(async function* ({ ctx, input, signal }) {
    await entry.precheck?.(ctx, input, deps);
    const procedure = backendCaller(backend, ctx, signal)[name];
    if (procedure === undefined) throw new Error(`Console backend has no procedure ${name}`);
    const iterable = (await procedure(input)) as AsyncIterable<unknown>;
    const iterator = iterable[Symbol.asyncIterator]();
    try {
      for (;;) {
        const step = await iterator.next();
        if (step.done === true) break;
        yield entry.project(step.value);
      }
    } finally {
      await iterator.return?.();
    }
  }) as AnyProcedure;
}

export function buildConsoleRouter(
  backend: unknown,
  opts: { lookupWorkload?: ConsoleLookupWorkload } = {},
): ReturnType<typeof t.router> {
  const deps: ConsolePrecheckDeps = {
    lookupWorkload: opts.lookupWorkload ?? defaultLookupWorkload,
  };
  const procs: CreateRouterOptions = {};
  for (const [name, entry] of Object.entries(CONSOLE_ALLOWLIST)) {
    procs[name] =
      entry.type === "subscription"
        ? wrapSubscription(backend, name, entry, deps)
        : entry.type === "mutation"
          ? wrapMutation(backend, name, entry, deps)
          : wrapQuery(backend, name, entry, deps);
  }
  return t.router(procs);
}
