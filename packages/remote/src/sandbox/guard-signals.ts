import { parseCompletionTimings } from "@llamactl/fleet-supervisor";

import { readBoundedJson } from "../workload/bounded-json.js";
import {
  inferenceObservations,
  type InferenceObservations,
} from "../workload/inference-observations.js";
import {
  GUARD_COUNTER_MIN_SECONDS,
  GUARD_PROBE_MAX_BYTES,
  GUARD_PROBE_PATH,
  GUARD_PROBE_PROMPT,
  GUARD_PROBE_TIMEOUT_MS,
  GUARD_SLICE,
  GUARD_SYSTEMCTL_TIMEOUT_MS,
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

export function createDecodeProbe(options: {
  url: string;
  tokens: number;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
}): () => Promise<number | undefined> {
  return async () => {
    try {
      const url = new URL(options.url);
      if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") return undefined;
      const response = await (options.fetch ?? globalThis.fetch)(new URL(GUARD_PROBE_PATH, url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "default",
          messages: [{ role: "user", content: GUARD_PROBE_PROMPT }],
          max_tokens: options.tokens,
          temperature: 0,
          stream: false,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(GUARD_PROBE_TIMEOUT_MS),
      });
      const body = await readBoundedJson(response, GUARD_PROBE_MAX_BYTES);
      if (!body.ok) return undefined;
      const value = parseCompletionTimings(body.value)?.predictedPerSecond;
      return value !== null && value !== undefined && Number.isFinite(value) && value > 0
        ? value
        : undefined;
    } catch {
      return undefined;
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
