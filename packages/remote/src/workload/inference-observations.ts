import { resolveEnv } from "@llamactl/core/env";
import {
  listLocalRoutes,
  type LocalRoute,
  workloadRuntimeDir,
  workloadRuntimeRoot,
} from "@llamactl/core/workloadRuntime";
import {
  type NodeMemSnapshot,
  probeNodeMem,
  readEngineMetrics,
  readSlotProgress,
  type SlotProgress,
} from "@llamactl/fleet-supervisor";
import { basename, isAbsolute, join, relative } from "node:path";
import { z } from "zod";

import { constants, open, realpath } from "../safe-fs.js";
import { readBoundedJson } from "./bounded-json.js";
import { readKapitsaObservation } from "./kapitsa-observations.js";
import { type ObservedModels, readObservedModels } from "./observed-models.js";

type ResolvedEnv = ReturnType<typeof resolveEnv>;

export interface InferenceRun {
  id: string | null;
  at: string | null;
  state: "completed" | "failed" | "cancelled";
  promptN: number | null;
  cachedN: number | null;
  generatedN: number | null;
  prefillTps: number | null;
  decodeTps: number | null;
  ttftMs: number | null;
  engineFirstMs?: number | null;
  queueMs: number | null;
  durationMs: number | null;
}

export interface ModelCapacity {
  slots: number;
  context: number | null;
}

/** Engine counters the sandbox decode guard derives a busy-time decode rate from. */
export interface EngineCounters {
  predictedTokens: number | null;
  predictedSeconds: number | null;
  processing: number | null;
}

interface WorkloadObservation {
  workload: string;
  slots: SlotProgress[] | null;
  capacity: ModelCapacity | null;
  queued: number | null;
  waiting?: number;
  allocatedBytes?: number | null;
  kvBytes?: number | null;
  source?: "kapitsa-control";
  runs: InferenceRun[] | null;
  engineCounters?: EngineCounters;
  /** The engine refused the decode guard's /slots or /metrics read as unauthorized. */
  unauthorized?: true;
}

export interface LocalInferenceRoute {
  workload: string;
  host: string;
  port: number;
  model: string;
}

export interface InferenceObservationOptions {
  /** Attach engine counters for the decode guard; the console view never asks for them. */
  engineCounters?: boolean;
  /** A bearer credential for a route's /slots and /metrics reads, for an engine started with an API key. */
  credentialFor?: (route: LocalInferenceRoute) => string | undefined;
}

export interface InferenceObservations {
  sampledAt: string;
  nodeMemory: NodeMemSnapshot;
  workloads: WorkloadObservation[];
  externalModels?: ObservedModels;
}

const MAX_LOG_BYTES = 256 * 1024;
const MAX_RUNS = 50;
// osmos-api's CONFIG_MAX is 1 << 20 and it refuses configs at or above it.
const MAX_OSMOS_CONFIG_BYTES = 1 << 20;
// /v1/models answers one model record, so a valid body is a few hundred bytes.
export const KAPITSA_MODEL_MAX_BODY_BYTES = 64 * 1024;
const KAPITSA_RUN =
  /^\[kapitsa\] chat: prompt (\d+) \(cached (\d+)\) in ([\d.]+) ms[^\n]*?, (\d+) tokens in [\d.]+ ms \(([\d.]+) tok\/s\), ([a-z_]+)/;
const GUFO_RUN =
  /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[[A-Z]+\] \[http\] request=(r\d+) event=completed method=POST path=\/v1\/chat\/completions (.*)$/;

function asNumber(value: string | undefined): number | null {
  if (value === undefined || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function parseRun(line: string): InferenceRun | null {
  const kapitsa = KAPITSA_RUN.exec(line);
  if (kapitsa !== null) {
    const promptN = asNumber(kapitsa[1]);
    const cachedN = asNumber(kapitsa[2]);
    const prefillMs = asNumber(kapitsa[3]);
    return {
      id: null,
      at: null,
      state: /^(?:stop|length|tool_calls)$/.test(kapitsa[6] ?? "") ? "completed" : "failed",
      promptN,
      cachedN,
      generatedN: asNumber(kapitsa[4]),
      prefillTps:
        promptN !== null && cachedN !== null && prefillMs && promptN > cachedN
          ? ((promptN - cachedN) * 1000) / prefillMs
          : null,
      decodeTps: asNumber(kapitsa[5]),
      ttftMs: null,
      queueMs: null,
      durationMs: null,
    };
  }

  const gufo = GUFO_RUN.exec(line);
  if (gufo === null) return null;
  const fields = new Map(
    [...(gufo[3] ?? "").matchAll(/(?:^| )([a-z_]+)=([^ ]+)/g)].map((match) => [match[1], match[2]]),
  );
  const status = asNumber(fields.get("status"));
  return {
    id: gufo[2] ?? null,
    at: gufo[1] ?? null,
    state:
      status !== null && status >= 200 && status < 300 && fields.get("outcome") === "completed"
        ? "completed"
        : "failed",
    promptN: asNumber(fields.get("prompt_tokens")),
    cachedN: asNumber(fields.get("cached_tokens")),
    generatedN: asNumber(fields.get("generated_tokens")),
    prefillTps: asNumber(fields.get("prefill_tps")),
    decodeTps: asNumber(fields.get("decode_tps")),
    ttftMs: asNumber(fields.get("ttft_ms")),
    queueMs: asNumber(fields.get("queue_ms")),
    durationMs: asNumber(fields.get("duration_ms")),
  };
}

export function parseInferenceRuns(lines: readonly string[]): InferenceRun[] {
  const runs: InferenceRun[] = [];
  for (let index = lines.length - 1; index >= 0 && runs.length < MAX_RUNS; index -= 1) {
    const run = parseRun(lines[index] ?? "");
    if (run !== null) runs.push(run);
  }
  return runs;
}

async function readRecentRuns(
  runtimeRoot: string,
  directory: string,
): Promise<InferenceRun[] | null> {
  try {
    const [root, dir] = await Promise.all([realpath(runtimeRoot), realpath(directory)]);
    const relativeDir = relative(root, dir);
    if (relativeDir.startsWith("..") || isAbsolute(relativeDir)) return null;
    const file = await open(
      join(dir, "modelhost.boot.log"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return null;
      const length = Math.min(stat.size, MAX_LOG_BYTES);
      const start = stat.size - length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, start);
      const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
      lines.pop();
      if (start > 0) lines.shift();
      return parseInferenceRuns(lines);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

const KapitsaModel = z.object({
  active: z.literal(true),
  slots: z.number().int().positive(),
  context_length: z.number().int().positive(),
});

async function readKapitsaCapacity(endpoint: URL, model: string): Promise<ModelCapacity | null> {
  try {
    if (endpoint.hostname !== "127.0.0.1" && endpoint.hostname !== "[::1]") return null;
    const response = await fetch(new URL(`/v1/models/${encodeURIComponent(model)}`, endpoint), {
      redirect: "error",
      signal: AbortSignal.timeout(1200),
    });
    const body = await readBoundedJson(response, KAPITSA_MODEL_MAX_BODY_BYTES);
    if (!body.ok) return null;
    const data = KapitsaModel.safeParse(body.value);
    return data.success ? { slots: data.data.slots, context: data.data.context_length } : null;
  } catch {
    return null;
  }
}

// osmos-api refuses an unknown or mistyped key and requires pack and model at
// boot (config.c), so a config it would refuse never describes the running
// server and yields no observation, and the HTTP slots fallback applies.
// osmos-api 934b51b9 config.c reads max_context, parallel and max_tokens only
// as JSON integers, and json.c makes 65536.0 or 6.5536e4 a JSON_FLOAT, so an
// integral float literal for any of them yields no observation either.
// Part of #557
const OSMOS_INTEGER_KEYS = new Set(["max_context", "parallel", "max_tokens"]);
const osmosPath = z
  .string()
  .min(1)
  .refine((value) => Buffer.byteLength(value, "utf8") < 4096);
const OsmosConfig = z.strictObject({
  pack: z
    .string()
    .min(1)
    .refine((value) => Buffer.byteLength(value, "utf8") <= 63),
  title: z.string().optional(),
  model: osmosPath,
  picks: osmosPath.optional(),
  drafter: osmosPath.optional(),
  overlay: osmosPath.optional(),
  budget_gib: z.number().positive().optional(),
  drafted_budget_gib: z.number().positive().optional(),
  no_guess: z.boolean().optional(),
  max_context: z.number().int().min(1).max(10_000_000),
  parallel: z.number().int().min(1).max(10_000_000).optional(),
  max_tokens: z.number().int().min(1).max(10_000_000).optional(),
});

// osmos-api exposes no /slots or /metrics endpoint, so capacity comes from the
// osmos.json the libosmos adapter wrote at prepareLaunch and the running
// osmos-api booted from. Each --parallel lane is bounded by the full
// max_context (osmos tools/serve/multi.c) and parallel defaults to 1
// (tools/api/config.c).
// The .osmos home must be a real directory inside the workload dir: a symlinked
// .osmos yields no observation, so the HTTP slots fallback applies instead of a
// foreign config. The adapter always replaces osmos.json through a same-dir temp
// file and a rename, so the config it wrote has exactly one link. A hard-linked
// osmos.json takes its contents from a file outside this workload's .osmos, so
// like a symlinked one it yields no observation and the HTTP slots fallback
// applies. The workload directory itself must not be a symlink, so another
// workload's dir never lends its osmos.json. Part of #557.
async function readLibosmosCapacity(
  runtimeRoot: string,
  directory: string,
): Promise<ModelCapacity | null> {
  try {
    const [root, dir] = await Promise.all([realpath(runtimeRoot), realpath(directory)]);
    const relativeDir = relative(root, dir);
    if (relativeDir.startsWith("..") || isAbsolute(relativeDir)) return null;
    if (dir !== join(root, basename(directory))) return null;
    // `dir` is already realpath'ed, so this holds exactly when .osmos is not a
    // symlink; a dangling link makes realpath throw into the null catch below.
    const home = join(dir, ".osmos");
    if ((await realpath(home)) !== home) return null;
    const file = await open(
      join(home, "osmos.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size >= MAX_OSMOS_CONFIG_BYTES || stat.nlink !== 1) {
        return null;
      }
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(buffer, 0, stat.size, 0);
      const floatLiteralKeys: string[] = [];
      const json: unknown = JSON.parse(
        buffer.toString("utf8", 0, bytesRead),
        (key: string, value: unknown, context?: { source?: string }): unknown => {
          if (
            typeof value === "number" &&
            OSMOS_INTEGER_KEYS.has(key) &&
            typeof context?.source === "string" &&
            !/^-?(?:0|[1-9]\d*)$/.test(context.source)
          ) {
            floatLiteralKeys.push(key);
          }
          return value;
        },
      );
      if (floatLiteralKeys.length > 0) return null;
      const parsed = OsmosConfig.safeParse(json);
      return parsed.success
        ? { slots: parsed.data.parallel ?? 1, context: parsed.data.max_context }
        : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

const probeFetch = ((input, init) =>
  fetch(input, { ...init, redirect: "error" })) as typeof globalThis.fetch;

function credentialFetch(credential: string | undefined): typeof globalThis.fetch {
  if (credential === undefined) return probeFetch;
  return ((input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${credential}`);
    return fetch(input, { ...init, headers, redirect: "error" });
  }) as typeof globalThis.fetch;
}

function refusedRead(reading: { available: boolean; reason?: string }): boolean {
  return !reading.available && (reading.reason === "HTTP 401" || reading.reason === "HTTP 403");
}

// Only the decode guard asks for these fields; the console view stays as it was.
function guardFields(
  observation: InferenceObservationOptions,
  slots: Awaited<ReturnType<typeof readSlotProgress>>,
  metrics: Awaited<ReturnType<typeof readEngineMetrics>>,
): Pick<WorkloadObservation, "engineCounters" | "unauthorized"> {
  if (observation.engineCounters !== true) return {};
  return {
    ...(metrics.available
      ? {
          engineCounters: {
            predictedTokens: metrics.metrics.predictedTokensTotal,
            predictedSeconds: metrics.metrics.predictedSecondsTotal ?? null,
            processing: metrics.metrics.requestsProcessing,
          },
        }
      : {}),
    ...(refusedRead(slots) || refusedRead(metrics) ? { unauthorized: true as const } : {}),
  };
}

async function observeHttpWorkload(
  env: ResolvedEnv,
  route: LocalRoute,
  dir: string,
  observation: InferenceObservationOptions,
): Promise<WorkloadObservation> {
  const host =
    route.host.includes(":") && !route.host.startsWith("[") ? `[${route.host}]` : route.host;
  const endpoint = new URL(`http://${host}:${String(route.port)}`);
  const credential = observation.credentialFor?.({
    workload: route.workload,
    host: route.host,
    port: route.port,
    model: route.model,
  });
  const options = { timeoutMs: 1200, fetch: credentialFetch(credential) };
  const [slots, metrics, runs, kapitsaCapacity, libosmosCapacity] = await Promise.all([
    readSlotProgress(endpoint.origin, options),
    readEngineMetrics(endpoint.origin, options),
    route.kind === "ModelHost" ? readRecentRuns(workloadRuntimeRoot(env), dir) : null,
    route.engine === "kapitsa" ? readKapitsaCapacity(endpoint, route.model) : null,
    route.engine === "libosmos" ? readLibosmosCapacity(workloadRuntimeRoot(env), dir) : null,
  ]);
  const contexts = new Set(slots.slots.map((slot) => slot.context));
  const capacity =
    kapitsaCapacity ??
    libosmosCapacity ??
    (slots.available
      ? {
          slots: slots.slots.length,
          context: contexts.size === 1 ? (slots.slots[0]?.context ?? null) : null,
        }
      : null);
  return {
    workload: route.workload,
    slots: slots.available && slots.slots.length <= 128 ? slots.slots : null,
    capacity,
    queued: metrics.metrics.requestsDeferred,
    runs,
    ...guardFields(observation, slots, metrics),
  };
}

async function observeWorkload(
  env: ResolvedEnv,
  route: LocalRoute,
  options: InferenceObservationOptions,
): Promise<WorkloadObservation> {
  const dir = workloadRuntimeDir(env, { name: route.workload });
  if (route.engine === "kapitsa") {
    const native = await readKapitsaObservation(dir, route.port, route.model);
    if (native !== null) {
      return {
        workload: route.workload,
        slots: native.slots,
        capacity: native.capacity,
        queued: null,
        waiting: native.waiting,
        allocatedBytes: native.allocatedBytes,
        kvBytes: native.kvBytes,
        source: "kapitsa-control",
        runs:
          native.runs.length > 0
            ? native.runs
            : await readRecentRuns(workloadRuntimeRoot(env), dir),
      };
    }
  }
  return await observeHttpWorkload(env, route, dir, options);
}

export async function inferenceObservations(
  options: InferenceObservationOptions = {},
): Promise<InferenceObservations> {
  const env = resolveEnv();
  const sampledAt = new Date().toISOString();
  const workloads = new Map(listLocalRoutes(env).map((route) => [route.workload, route]));
  const observations = Promise.all(
    [...workloads.values()].map((route) => observeWorkload(env, route, options)),
  );
  const [nodeMemory, rows, externalModels] = await Promise.all([
    probeNodeMem(),
    observations,
    readObservedModels(
      process.env["LLAMACTL_OBSERVED_MODELS_FILE"],
      join(env.LOCAL_AI_RUNTIME_DIR, "observed-models.json"),
    ),
  ]);
  return { sampledAt, nodeMemory, workloads: rows, externalModels };
}

export function localInferenceRoutes(): LocalInferenceRoute[] {
  return listLocalRoutes(resolveEnv()).map(({ workload, host, port, model }) => ({
    workload,
    host,
    port,
    model,
  }));
}
