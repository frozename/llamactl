import type { SandboxSettings } from "@llamactl/core/config/agent-sandbox-config";

import { parseCompletionTimings } from "@llamactl/fleet-supervisor";

import { readBoundedJson } from "../workload/bounded-json.js";
import {
  type InferenceObservationOptions,
  inferenceObservations,
  type InferenceObservations,
  type InferenceRun,
  type LocalInferenceRoute,
} from "../workload/inference-observations.js";
import {
  type DecodeGuardDependencies,
  GUARD_COUNTER_MIN_SECONDS,
  GUARD_PROBE_MAX_BYTES,
  GUARD_PROBE_PATH,
  GUARD_PROBE_PROMPT,
  GUARD_PROBE_TIMEOUT_MS,
  GUARD_SAMPLE_INTERVAL_MS,
  GUARD_SLICE,
  GUARD_SYSTEMCTL_TIMEOUT_MS,
  type GuardProbeFailure,
  type GuardThrottleDisabled,
  type PassiveReading,
} from "./decode-guard.js";

type Workload = InferenceObservations["workloads"][number];
// since is the read after which the counted generation began; undefined means
// it may have begun before the first read.
type Counters = { tokens: number; seconds: number; since: number | undefined };
type Sample = PassiveReading["samples"][number];
// read is this observation's index; lastQuiet is the latest earlier read that
// saw the workload with nothing in flight.
type ReadContext = { read: number; quiet: boolean; lastQuiet: number | undefined };

function hasTraffic(workload: Workload): boolean {
  const processing = workload.engineCounters?.processing ?? null;
  return (
    (workload.slots === null && workload.queued === null && processing === null) ||
    (workload.queued ?? 0) > 0 ||
    (workload.waiting ?? 0) > 0 ||
    (processing ?? 0) > 0 ||
    (workload.slots?.some((slot) => slot.processing !== false) ?? false)
  );
}

// The guard ticks once per read, so a span counts both reads and ticks.
function sample(source: string, decodeTps: number, read: number, since?: number): Sample {
  const spanTicks = since === undefined ? read + 1 : Math.min(read + 1, Math.max(1, read - since));
  return { source, decodeTps, ...(spanTicks === 1 ? {} : { spanTicks }) };
}

// llama-server adds a request's tokens and generation time to its counters when
// the request finishes, so the delta is the decode rate of the requests that
// finished in between, measured while inference was busy. Those requests began
// after the last read that saw nothing in flight.
function collectCounters(
  workload: Workload,
  seen: Map<string, Counters>,
  samples: Sample[],
  context: ReadContext,
): void {
  const tokens = workload.engineCounters?.predictedTokens ?? null;
  const seconds = workload.engineCounters?.predictedSeconds ?? null;
  if (tokens === null || seconds === null) {
    seen.delete(workload.workload);
    return;
  }
  const since = context.quiet ? context.read : context.lastQuiet;
  const previous = seen.get(workload.workload);
  if (previous === undefined || tokens < previous.tokens || seconds < previous.seconds) {
    seen.set(workload.workload, { tokens, seconds, since });
    return;
  }
  const elapsed = seconds - previous.seconds;
  if (elapsed < GUARD_COUNTER_MIN_SECONDS) {
    if (context.quiet && elapsed === 0 && tokens === previous.tokens)
      seen.set(workload.workload, { ...previous, since: context.read });
    return;
  }
  seen.set(workload.workload, { tokens, seconds, since });
  const decodeTps = (tokens - previous.tokens) / elapsed;
  if (Number.isFinite(decodeTps) && decodeTps > 0)
    samples.push(sample(workload.workload, decodeTps, context.read, previous.since));
}

// A run first listed now finished since the previous read. It began after the
// last read that saw nothing in flight, and no earlier than its own duration
// before the previous read; reads are at least a sample interval apart.
function runSince(run: InferenceRun, context: ReadContext): number | undefined {
  const bounds = [
    context.lastQuiet,
    run.durationMs === null || !Number.isFinite(run.durationMs) || run.durationMs < 0
      ? undefined
      : context.read - 1 - Math.ceil(run.durationMs / GUARD_SAMPLE_INTERVAL_MS),
  ].filter((bound) => bound !== undefined);
  return bounds.length === 0 ? undefined : Math.max(...bounds);
}

function collectRuns(
  workload: Workload,
  seen: Map<string, Set<string>>,
  samples: Sample[],
  context: ReadContext,
): void {
  if (workload.runs === null) return;
  const previous = seen.get(workload.workload);
  const current = new Set<string>();
  for (const run of workload.runs) {
    if (run.id === null && run.at === null) continue;
    const key = `${workload.workload}\0${String(run.id)}\0${String(run.at)}`;
    current.add(key);
    if (
      previous !== undefined &&
      !previous.has(key) &&
      run.state === "completed" &&
      run.decodeTps !== null &&
      Number.isFinite(run.decodeTps) &&
      run.decodeTps > 0
    )
      samples.push(sample(workload.workload, run.decodeTps, context.read, runSince(run, context)));
  }
  seen.set(workload.workload, current);
}

type ObserverState = {
  seen: Map<string, Set<string>>;
  counters: Map<string, Counters>;
  quietAt: Map<string, number>;
  refused: Set<string>;
};

// The guard sends the probe credential only on its reads of the probed workload,
// so repointing guard.probe.url at any other workload would unkey the probed one.
function refusalHint(probeTarget: boolean): string {
  return probeTarget
    ? "set guard.probe.apiKeyRef to its API key and guard.probe.url to its address"
    : "the guard reads this workload without credentials, so its engine must answer /slots and /metrics without a key";
}

// Warns once per workload when its engine starts refusing the guard's reads.
function noteRefusal(
  workload: Workload,
  refused: Set<string>,
  isProbeTarget: (workload: string) => boolean,
): boolean {
  if (workload.unauthorized !== true) {
    refused.delete(workload.workload);
    return false;
  }
  if (!refused.has(workload.workload))
    console.warn(
      `[sandbox] guard reads of workload ${workload.workload} were refused as unauthorized; ${refusalHint(isProbeTarget(workload.workload))}`,
    );
  refused.add(workload.workload);
  return true;
}

// Returns whether the workload had anything in flight.
function observeWorkload(
  workload: Workload,
  state: ObserverState,
  read: number,
  samples: Sample[],
): boolean {
  const quiet = !hasTraffic(workload);
  const context = { read, quiet, lastQuiet: state.quietAt.get(workload.workload) };
  // Engine logs are the finer signal; counters stand in where no run is logged.
  if (workload.runs === null || workload.runs.length === 0)
    collectCounters(workload, state.counters, samples, context);
  else state.counters.delete(workload.workload);
  collectRuns(workload, state.seen, samples, context);
  if (quiet) state.quietAt.set(workload.workload, read);
  return !quiet;
}

// isProbeTarget says whether a workload is the one guard.probe.url points at.
export function createPassiveObserver(
  load: () => Promise<InferenceObservations> = () =>
    inferenceObservations({ engineCounters: true }),
  isProbeTarget: (workload: string) => boolean = () => false,
): () => Promise<PassiveReading> {
  const state: ObserverState = {
    seen: new Map(),
    counters: new Map(),
    quietAt: new Map(),
    refused: new Set(),
  };
  let reads = 0;
  return async () => {
    const read = reads++;
    try {
      const observation = await load();
      const samples: Sample[] = [];
      let traffic = observation.workloads.length === 0;
      let unauthorized = 0;
      const present = new Set<string>();
      for (const workload of observation.workloads) {
        present.add(workload.workload);
        traffic = observeWorkload(workload, state, read, samples) || traffic;
        if (noteRefusal(workload, state.refused, isProbeTarget)) unauthorized++;
      }
      for (const map of [state.counters, state.quietAt, state.refused])
        for (const name of map.keys()) if (!present.has(name)) map.delete(name);
      return { samples, traffic, ...(unauthorized > 0 ? { unauthorized } : {}) };
    } catch {
      return { samples: [], traffic: true };
    }
  };
}

function bare(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

// A wildcard bind answers on the loopback address of its own family. An IPv6
// wildcard is dual-stack unless the engine sets IPV6_V6ONLY, which llama-server's
// HTTP library leaves off by default. "localhost" may resolve to either family;
// a wrong guess there shows as an unreachable probe, not a silent mismatch.
const ANSWERS_ON: Readonly<Record<string, readonly string[]>> = {
  "0.0.0.0": ["127.0.0.1"],
  "::": ["127.0.0.1", "::1"],
  localhost: ["127.0.0.1", "::1"],
};

function answersOn(routeHost: string, target: string): boolean {
  const host = bare(routeHost);
  return (
    host === target ||
    (Object.hasOwn(ANSWERS_ON, host) && ANSWERS_ON[host]?.includes(target) === true)
  );
}

export function matchProbeRoute(
  url: string,
  routes: readonly LocalInferenceRoute[],
): LocalInferenceRoute | undefined {
  const target = URL.parse(url);
  if (target === null) return undefined;
  const host = bare(target.hostname);
  const port = Number(target.port || "80");
  return routes.find((route) => route.port === port && answersOn(route.host, host));
}

function failed(failure: string): GuardProbeFailure {
  return { failure };
}

type DecodeProbeOptions = {
  url: string;
  tokens: number;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  credential?: string | undefined;
  routes?: () => readonly LocalInferenceRoute[];
};

// Probe only an address a local inference workload serves, naming its model.
function probeModel(options: DecodeProbeOptions): string | GuardProbeFailure {
  if (options.routes === undefined) return "default";
  try {
    return matchProbeRoute(options.url, options.routes())?.model ?? failed("no-route");
  } catch {
    return failed("no-route");
  }
}

async function sendProbe(
  url: URL,
  model: string,
  options: DecodeProbeOptions,
): Promise<Response | GuardProbeFailure> {
  try {
    return await (options.fetch ?? globalThis.fetch)(new URL(GUARD_PROBE_PATH, url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.credential === undefined
          ? {}
          : { authorization: `Bearer ${options.credential}` }),
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: GUARD_PROBE_PROMPT }],
        max_tokens: options.tokens,
        temperature: 0,
        stream: false,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(GUARD_PROBE_TIMEOUT_MS),
    });
  } catch (error) {
    return failed(
      error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unreachable",
    );
  }
}

async function readProbeResponse(response: Response): Promise<number | GuardProbeFailure> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return failed(
      response.status === 401 || response.status === 403
        ? "unauthorized"
        : `http-${String(response.status)}`,
    );
  }
  try {
    const body = await readBoundedJson(response, GUARD_PROBE_MAX_BYTES);
    if (!body.ok) return failed("invalid-body");
    const value = parseCompletionTimings(body.value)?.predictedPerSecond;
    return value !== null && value !== undefined && Number.isFinite(value) && value > 0
      ? value
      : failed("no-timings");
  } catch {
    return failed("unreachable");
  }
}

export function createDecodeProbe(
  options: DecodeProbeOptions,
): () => Promise<number | GuardProbeFailure> {
  return async () => {
    const url = URL.parse(options.url);
    if (url === null) return failed("invalid-url");
    if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") return failed("not-loopback");
    const model = probeModel(options);
    if (typeof model !== "string") return model;
    const response = await sendProbe(url, model, options);
    return "failure" in response ? response : await readProbeResponse(response);
  };
}

export function sliceQuotaArgv(pct: number): readonly string[] {
  if (!Number.isInteger(pct) || pct < 1) throw new Error("Invalid quota");
  return [
    "systemctl",
    "--user",
    "set-property",
    "--runtime",
    GUARD_SLICE,
    `CPUQuota=${String(pct)}%`,
  ];
}
type Spawn = (options: { cmd: string[]; stdout: "ignore"; stderr: "ignore" }) => {
  exited: Promise<number>;
  kill(): unknown;
};
export async function runSliceQuota(
  pct: number,
  spawn: Spawn = (options) => Bun.spawn(options),
): Promise<{ code: number }> {
  const argv = sliceQuotaArgv(pct);
  const child = spawn({ cmd: [...argv], stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => {
    child.kill();
  }, GUARD_SYSTEMCTL_TIMEOUT_MS);
  try {
    return { code: await child.exited };
  } finally {
    clearTimeout(timer);
  }
}
export function createSliceThrottle(
  run?: (argv: readonly string[]) => Promise<{ code: number }>,
): (pct: number) => Promise<boolean> {
  return async (pct) => {
    try {
      if ((await (run ? run(sliceQuotaArgv(pct)) : runSliceQuota(pct))).code === 0) return true;
    } catch (error) {
      console.warn("[sandbox] quota failed:", error);
      return false;
    }
    console.warn("[sandbox] quota failed");
    return false;
  };
}

export function guardThrottleState(
  cgroupParent: string | undefined,
  cpuQuotaPct: number,
): { enabled: true } | { enabled: false; reason: GuardThrottleDisabled } {
  if (cpuQuotaPct <= 0) return { enabled: false, reason: "no-cpu-quota" };
  if (cgroupParent === undefined) return { enabled: false, reason: "no-cgroup-parent" };
  // Quota changes stay on the dedicated sandbox slice; any other slice may hold inference.
  if (cgroupParent !== GUARD_SLICE) return { enabled: false, reason: "slice-mismatch" };
  return { enabled: true };
}

const THROTTLE_DISABLED: Record<GuardThrottleDisabled, string> = {
  "no-cpu-quota": "pool.cpuQuotaPct is 0",
  "no-cgroup-parent": `cgroupParent is not set, so leases do not run in ${GUARD_SLICE}`,
  "slice-mismatch": `cgroupParent is not ${GUARD_SLICE}, the only slice the guard adjusts`,
};

type GuardSignals = Pick<
  DecodeGuardDependencies,
  "throttleEnabled" | "throttleDisabled" | "observe" | "probe" | "setQuota"
>;

// Resolves the guard's signals from the sandbox settings and warns at startup
// about anything that keeps the guard from measuring or throttling.
export function createGuardSignals(
  settings: Pick<Extract<SandboxSettings, { enabled: true }>, "cgroupParent" | "pool" | "guard">,
  io: {
    routes(): readonly LocalInferenceRoute[];
    resolveCredential(ref: string): string;
    observations?: (options: InferenceObservationOptions) => Promise<InferenceObservations>;
  },
): GuardSignals {
  const { url, tokens, apiKeyRef } = settings.guard.probe;
  const throttle = guardThrottleState(settings.cgroupParent, settings.pool.cpuQuotaPct);
  if (!throttle.enabled)
    console.warn(
      `[sandbox] guard CPU throttling is off: ${THROTTLE_DISABLED[throttle.reason]}; the throttled band only refuses new leases below priority 2`,
    );
  let credential: string | undefined;
  if (apiKeyRef !== undefined) {
    try {
      const value = io.resolveCredential(apiKeyRef);
      credential = value === "" ? undefined : value;
    } catch {
      credential = undefined;
    }
    if (credential === undefined)
      console.warn(
        "[sandbox] guard probe credential could not be resolved; the probe runs without it",
      );
  }
  let routes: readonly LocalInferenceRoute[] = [];
  try {
    routes = io.routes();
  } catch {
    routes = [];
  }
  if (matchProbeRoute(url, routes) === undefined)
    console.warn(
      "[sandbox] guard probe URL matches no local inference route; the probe sends nothing until one serves it",
    );
  // A workload is the probe target when a route of it matches guard.probe.url,
  // the same rule that decides which reads carry the credential.
  const isProbeTarget = (workload: string): boolean => {
    try {
      return io
        .routes()
        .some(
          (route) => route.workload === workload && matchProbeRoute(url, [route]) !== undefined,
        );
    } catch {
      return false;
    }
  };
  return {
    throttleEnabled: throttle.enabled,
    ...(throttle.enabled ? {} : { throttleDisabled: throttle.reason }),
    // An engine started with an API key wants it on /slots and /metrics as well.
    observe: createPassiveObserver(
      () =>
        (io.observations ?? inferenceObservations)({
          engineCounters: true,
          credentialFor: (route) =>
            credential !== undefined && matchProbeRoute(url, [route]) !== undefined
              ? credential
              : undefined,
        }),
      isProbeTarget,
    ),
    probe: createDecodeProbe({ url, tokens, credential, routes: () => io.routes() }),
    setQuota: createSliceThrottle(),
  };
}
