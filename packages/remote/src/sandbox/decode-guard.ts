import type { SandboxSettings } from "@llamactl/core/config/agent-sandbox-config";

import type { HostReport } from "./host-facts.js";

// Poll frequently enough to react to sustained decode changes.
export const GUARD_SAMPLE_INTERVAL_MS = 5000;
// Avoid adding frequent idle inference work.
export const GUARD_PROBE_INTERVAL_MS = 15000;
// Bound the duration of an idle probe.
export const GUARD_PROBE_TIMEOUT_MS = 10000;
// Bound the response retained from a probe.
export const GUARD_PROBE_MAX_BYTES = 65536;
// Use the completion endpoint for the fixed probe.
export const GUARD_PROBE_PATH = "/v1/chat/completions";
// Keep the probe input constant across measurements.
export const GUARD_PROBE_PROMPT = "Count from one to ten.";
// Separate probe measurements from workload measurements.
export const GUARD_PROBE_SOURCE = "decode-probe";
// Require a margin before recovering a band.
export const GUARD_HYSTERESIS = 0.02;
// Tolerate floating point rounding at band boundaries.
export const GUARD_RATIO_EPSILON = 1e-9;
// Retain open measurements for thirty minutes.
export const GUARD_BASELINE_WINDOW_MS = 1_800_000;
// Compare against the upper decile of open measurements.
export const GUARD_BASELINE_QUANTILE = 0.9;
// Avoid decisions from an isolated baseline observation.
export const GUARD_MIN_BASELINE_SAMPLES = 3;
// Bound memory used by measurements.
export const GUARD_MAX_SAMPLES = 512;
// Halve sandbox CPU while inference is impaired.
export const GUARD_THROTTLE_FACTOR = 0.5;
// Restrict quota changes to the sandbox slice.
export const GUARD_SLICE = "llsbx.slice";
// Bound the quota command duration.
export const GUARD_SYSTEMCTL_TIMEOUT_MS = 5000;
// An idle host must be able to acquire its first lease.
export const GUARD_INITIAL_BAND = "open";

type GuardBand = HostReport["guard"]["state"];
export type GuardThresholds = Pick<
  Extract<SandboxSettings, { enabled: true }>["guard"],
  "windowS" | "openAtOrAbove" | "closedBelow" | "preemptAfterS"
>;
export type PassiveReading = { samples: { source: string; decodeTps: number }[]; traffic: boolean };
export type GuardLease = { leaseId: string; client: string; preemptible: boolean };
export type GuardLeases = {
  active(): Promise<readonly GuardLease[]>;
  preempt(lease: GuardLease): Promise<void>;
};
export type GuardPorts = { wake(): void; leases: GuardLeases };
export type SandboxGuardHandle = { start(ports: GuardPorts): void; stop(): Promise<void> };
export type DecodeGuard = SandboxGuardHandle & {
  band(): GuardBand;
  probes(): HostReport["guard"]["probes"];
  tick(): Promise<void>;
};

export function nextBand(
  current: GuardBand,
  ratio: number,
  thresholds: GuardThresholds,
): GuardBand {
  const meets = (n: number): boolean => ratio + GUARD_RATIO_EPSILON >= n;
  if (!meets(thresholds.closedBelow)) return "closed";
  if (current === "closed" && !meets(thresholds.closedBelow + GUARD_HYSTERESIS)) return "closed";
  if (!meets(thresholds.openAtOrAbove)) return "throttled";
  if (current !== "open" && !meets(thresholds.openAtOrAbove + GUARD_HYSTERESIS)) return "throttled";
  return "open";
}

type Sample = { at: number; source: string; decodeTps: number; baseline: boolean };
type Dependencies = {
  thresholds: GuardThresholds;
  cpuQuotaPct: number;
  throttleEnabled: boolean;
  observe(): Promise<PassiveReading>;
  probe(): Promise<number | undefined>;
  setQuota(pct: number): Promise<boolean>;
  nowMs(): number;
  schedule?: (run: () => void, ms: number) => () => void;
};

function quantile(values: number[], q: number): number {
  values.sort((a, b) => a - b);
  const index = (values.length - 1) * q;
  const lower = Math.floor(index);
  const low = values[lower] ?? 0;
  return low + ((values[Math.ceil(index)] ?? 0) - low) * (index - lower);
}

function defaultSchedule(run: () => void, ms: number): () => void {
  const timer = setInterval(run, ms);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

function addSample(
  samples: Sample[],
  at: number,
  source: string,
  decodeTps: number,
  baseline: boolean,
): void {
  if (Number.isFinite(decodeTps) && decodeTps > 0)
    samples.push({ at, source, decodeTps, baseline });
}

function calculateRatio(
  state: { samples: Sample[]; probes: HostReport["guard"]["probes"] },
  band: GuardBand,
  now: number,
  thresholds: GuardThresholds,
): number | undefined {
  state.samples = state.samples.filter((s) =>
    s.baseline
      ? band !== "open" || now - s.at <= GUARD_BASELINE_WINDOW_MS
      : now - s.at <= thresholds.windowS * 1000,
  );
  while (state.samples.length > GUARD_MAX_SAMPLES) {
    const index = state.samples.findIndex((s) => !s.baseline);
    state.samples.splice(index < 0 ? 0 : index, 1);
  }
  const results: number[] = [];
  state.probes = [];
  for (const source of new Set(state.samples.map((s) => s.source))) {
    const base = state.samples
      .filter((s) => s.source === source && s.baseline)
      .map((s) => s.decodeTps);
    const window = state.samples
      .filter((s) => s.source === source && now - s.at <= thresholds.windowS * 1000)
      .map((s) => s.decodeTps);
    if (base.length < GUARD_MIN_BASELINE_SAMPLES || window.length === 0) continue;
    const median = quantile(window, 0.5);
    const value = median / quantile(base, GUARD_BASELINE_QUANTILE);
    results.push(value);
    if (/^[A-Za-z0-9._-]{1,128}$/.test(source))
      state.probes.push({
        workload: source,
        value: Math.round(median * 1000) / 1000,
        ok: value + GUARD_RATIO_EPSILON >= thresholds.closedBelow,
      });
  }
  return results.length ? Math.min(...results) : undefined;
}

export function createDecodeGuard(deps: Dependencies): DecodeGuard {
  let band: GuardBand = GUARD_INITIAL_BAND;
  let ports: GuardPorts | undefined;
  let cancel: (() => void) | undefined;
  let inFlight: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let closedSince: number | undefined;
  let appliedQuota: number | undefined;
  let lastProbeAt = -Infinity;
  const state: { samples: Sample[]; probes: HostReport["guard"]["probes"] } = {
    samples: [],
    probes: [],
  };
  function add(now: number, source: string, decodeTps: number): void {
    addSample(state.samples, now, source, decodeTps, band === "open");
  }
  async function readLeases(): Promise<readonly GuardLease[] | undefined> {
    try {
      return await ports?.leases.active();
    } catch {
      return undefined;
    }
  }
  async function collect(now: number, leases: readonly GuardLease[] | undefined): Promise<void> {
    const reading = await deps.observe();
    for (const sample of reading.samples) add(now, sample.source, sample.decodeTps);
    if (leases?.length && !reading.traffic && now - lastProbeAt >= GUARD_PROBE_INTERVAL_MS) {
      lastProbeAt = now;
      const value = await deps.probe();
      if (value !== undefined) add(now, GUARD_PROBE_SOURCE, value);
    }
  }
  function decide(now: number, currentRatio: number | undefined): void {
    if (currentRatio === undefined) return;
    const next = nextBand(band, currentRatio, deps.thresholds);
    if (next === band) return;
    band = next;
    closedSince = next === "closed" ? now : undefined;
    try {
      ports?.wake();
    } catch {
      /* Wake is advisory. */
    }
  }
  async function reconcile(): Promise<void> {
    const desired =
      band === "open"
        ? deps.cpuQuotaPct
        : Math.max(1, Math.floor(deps.cpuQuotaPct * GUARD_THROTTLE_FACTOR));
    if (deps.throttleEnabled && desired !== appliedQuota && (await deps.setQuota(desired)))
      appliedQuota = desired;
  }
  async function preempt(leases: readonly GuardLease[]): Promise<void> {
    for (const lease of leases) {
      if (!lease.preemptible) continue;
      try {
        await ports?.leases.preempt(lease);
      } catch {
        /* Continue with other leases. */
      }
    }
  }
  async function run(): Promise<void> {
    const now = deps.nowMs();
    const leases = await readLeases();
    await collect(now, leases);
    const currentRatio = calculateRatio(state, band, now, deps.thresholds);
    decide(now, currentRatio);
    await reconcile();
    if (
      currentRatio !== undefined &&
      band === "closed" &&
      closedSince !== undefined &&
      now - closedSince >= deps.thresholds.preemptAfterS * 1000
    )
      await preempt(leases ?? []);
  }
  function tick(): Promise<void> {
    return (inFlight ??= run().finally(() => {
      inFlight = undefined;
    }));
  }
  return {
    band: () => band,
    probes: () => state.probes,
    tick,
    start(value): void {
      if (cancel) return;
      ports = value;
      cancel = (deps.schedule ?? defaultSchedule)(() => {
        void tick().catch((error: unknown) => {
          console.warn(
            "[sandbox] guard tick failed:",
            error instanceof Error ? error.message : error,
          );
        });
      }, GUARD_SAMPLE_INTERVAL_MS);
    },
    stop(): Promise<void> {
      return (stopping ??= (async (): Promise<void> => {
        cancel?.();
        await inFlight;
        if (deps.throttleEnabled && appliedQuota !== deps.cpuQuotaPct) {
          try {
            await deps.setQuota(deps.cpuQuotaPct);
          } catch {
            /* Shutdown remains best effort. */
          }
        }
      })());
    },
  };
}
