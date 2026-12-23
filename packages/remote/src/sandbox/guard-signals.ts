import { parseCompletionTimings } from "@llamactl/fleet-supervisor";

import { readBoundedJson } from "../workload/bounded-json.js";
import {
  inferenceObservations,
  type InferenceObservations,
  type LocalInferenceRoute,
} from "../workload/inference-observations.js";
import {
  GUARD_COUNTER_MIN_SECONDS,
  GUARD_PROBE_MAX_BYTES,
  GUARD_PROBE_PATH,
  GUARD_PROBE_PROMPT,
  GUARD_PROBE_TIMEOUT_MS,
  GUARD_SLICE,
  GUARD_SYSTEMCTL_TIMEOUT_MS,
  type GuardProbeFailure,
  type PassiveReading,
} from "./decode-guard.js";

type Workload = InferenceObservations["workloads"][number];
type Counters = { tokens: number; seconds: number };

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

// llama-server adds a request's tokens and generation time to its counters when
// the request finishes, so the delta is the decode rate of the requests that
// finished in between, measured while inference was busy.
function collectCounters(
  workload: Workload,
  seen: Map<string, Counters>,
  samples: PassiveReading["samples"],
): void {
  const tokens = workload.engineCounters?.predictedTokens ?? null;
  const seconds = workload.engineCounters?.predictedSeconds ?? null;
  if (tokens === null || seconds === null) {
    seen.delete(workload.workload);
    return;
  }
  const previous = seen.get(workload.workload);
  if (previous === undefined || tokens < previous.tokens || seconds < previous.seconds) {
    seen.set(workload.workload, { tokens, seconds });
    return;
  }
  const elapsed = seconds - previous.seconds;
  if (elapsed < GUARD_COUNTER_MIN_SECONDS) return;
  seen.set(workload.workload, { tokens, seconds });
  const decodeTps = (tokens - previous.tokens) / elapsed;
  if (Number.isFinite(decodeTps) && decodeTps > 0)
    samples.push({ source: workload.workload, decodeTps });
}

function collectRuns(
  workload: Workload,
  seen: Map<string, Set<string>>,
  samples: PassiveReading["samples"],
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
      samples.push({ source: workload.workload, decodeTps: run.decodeTps });
  }
  seen.set(workload.workload, current);
}

export function createPassiveObserver(
  read: () => Promise<InferenceObservations> = () =>
    inferenceObservations({ engineCounters: true }),
): () => Promise<PassiveReading> {
  const seen = new Map<string, Set<string>>();
  const counters = new Map<string, Counters>();
  return async () => {
    try {
      const observation = await read();
      const samples: PassiveReading["samples"] = [];
      let traffic = observation.workloads.length === 0;
      const present = new Set<string>();
      for (const workload of observation.workloads) {
        present.add(workload.workload);
        traffic ||= hasTraffic(workload);
        // Engine logs are the finer signal; counters stand in where no run is logged.
        if (workload.runs === null || workload.runs.length === 0)
          collectCounters(workload, counters, samples);
        else counters.delete(workload.workload);
        if (workload.runs === null) continue;
        collectRuns(workload, seen, samples);
      }
      for (const name of counters.keys()) if (!present.has(name)) counters.delete(name);
      return { samples, traffic };
    } catch {
      return { samples: [], traffic: true };
    }
  };
}

// A wildcard bind also answers on loopback.
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::"]);

function bare(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function matchProbeRoute(
  url: string,
  routes: readonly LocalInferenceRoute[],
): LocalInferenceRoute | undefined {
  const target = URL.parse(url);
  if (target === null) return undefined;
  const host = bare(target.hostname);
  const port = Number(target.port || "80");
  return routes.find(
    (route) =>
      route.port === port &&
      (bare(route.host) === host ||
        WILDCARD_HOSTS.has(bare(route.host)) ||
        route.host === "localhost"),
  );
}

function failed(failure: string): GuardProbeFailure {
  return { failure };
}

export function createDecodeProbe(options: {
  url: string;
  tokens: number;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  credential?: string | undefined;
  routes?: () => readonly LocalInferenceRoute[];
}): () => Promise<number | GuardProbeFailure> {
  return async () => {
    const url = URL.parse(options.url);
    if (url === null) return failed("invalid-url");
    if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") return failed("not-loopback");
    let model = "default";
    if (options.routes !== undefined) {
      // Probe only an address a local inference workload serves.
      let route: LocalInferenceRoute | undefined;
      try {
        route = matchProbeRoute(options.url, options.routes());
      } catch {
        return failed("no-route");
      }
      if (route === undefined) return failed("no-route");
      model = route.model;
    }
    let response: Response;
    try {
      response = await (options.fetch ?? globalThis.fetch)(new URL(GUARD_PROBE_PATH, url), {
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
