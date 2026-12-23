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
// Keep a source's zero-lease measurements for thirty minutes behind its newest one.
export const GUARD_BASELINE_WINDOW_MS = 1_800_000;
// Compare against the upper decile of zero-lease measurements.
export const GUARD_BASELINE_QUANTILE = 0.9;
// Re-measure the probe reference this often while no lease is active.
export const GUARD_REFERENCE_REFRESH_MS = GUARD_BASELINE_WINDOW_MS;
// Forget a source, reference included, once it has produced no sample for this long.
export const GUARD_BASELINE_STALE_MS = 2 * GUARD_BASELINE_WINDOW_MS;
// Avoid decisions from an isolated baseline observation; a source always keeps this many.
export const GUARD_MIN_BASELINE_SAMPLES = 3;
// Bound memory used by measurements.
export const GUARD_MAX_SAMPLES = 512;
// Accumulate this much engine generation time before deriving a decode rate.
export const GUARD_COUNTER_MIN_SECONDS = 1;
// Halve sandbox CPU while inference is impaired.
export const GUARD_THROTTLE_FACTOR = 0.5;
// Restrict quota changes to the sandbox slice.
export const GUARD_SLICE = "llsbx.slice";
// Bound the quota command duration.
export const GUARD_SYSTEMCTL_TIMEOUT_MS = 5000;
// An idle host must be able to acquire its first lease.
export const GUARD_INITIAL_BAND = "open";
// Throttle after this many ticks of inference traffic under a lease with no usable measurement.
export const GUARD_BLIND_TICKS = 6;
// Workload names cannot contain a colon, so offer entries with this prefix are guard conditions.
export const GUARD_CONDITION_PREFIX = "guard:";
// A longer pause between ticks restarts the run of zero-lease ticks, since a lease could
// have come and gone unseen; a tick that waits out the probe timeout stays within it.
export const GUARD_REFERENCE_GAP_MS = GUARD_PROBE_TIMEOUT_MS + 2 * GUARD_SAMPLE_INTERVAL_MS;

export type GuardBand = HostReport["guard"]["state"];
export type GuardThresholds = Pick<
  Extract<SandboxSettings, { enabled: true }>["guard"],
  "windowS" | "openAtOrAbove" | "closedBelow" | "preemptAfterS"
> & { minDecodeTps?: Readonly<Record<string, number>> | undefined };
// spanTicks is how many ticks back the measured interval may reach; absent means one,
// the interval since the previous tick's observation. unauthorized counts workloads
// whose engine refused the guard's reads.
export type PassiveReading = {
  samples: { source: string; decodeTps: number; spanTicks?: number }[];
  traffic: boolean;
  unauthorized?: number;
};
export type GuardCondition = { name: string; value: number };
export type GuardProbeFailure = { failure: string };
export type GuardThrottleDisabled = "no-cgroup-parent" | "slice-mismatch" | "no-cpu-quota";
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
  historyLoss(): number;
  historyPending(): boolean;
  probeFailures(): number;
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

// A baseline sample measured an interval in which no lease was active.
type Sample = { at: number; source: string; decodeTps: number; baseline: boolean };
type GuardState = {
  samples: Sample[];
  probes: HostReport["guard"]["probes"];
  lastSeen: Map<string, number>;
};
type Measurement = { ratio: number | undefined; belowMinimum: number; hasReference: boolean };
export type GuardHistorySample = {
  kind: "passive" | "probe";
  source: string;
  decodeTps: number;
  measurementTimeMs: null;
  intervalSlot: null;
};
export type GuardHistoryTick = {
  observedAtMs: number;
  samples: GuardHistorySample[];
  preBand: GuardBand;
  postBand: GuardBand;
  ratio: number | null;
  conditions: GuardCondition[];
  probeFailures: number;
  configuredQuota: number;
  desiredQuota: number | null;
  lastAppliedQuota: number | null;
  gap: boolean;
  error: string | null;
  lostBefore: number;
  attribution: {
    leaseId: string | null;
    activeLeases: number | null;
    reason:
      | "single-lease"
      | "no-lease"
      | "multiple-leases"
      | "lease-changed"
      | "leases-unknown"
      | "window-unbounded";
  };
};
export type GuardHistoryRecorder = { record(tick: GuardHistoryTick): void | Promise<void> };

export type DecodeGuardDependencies = {
  thresholds: GuardThresholds;
  history?: GuardHistoryRecorder;
  cpuQuotaPct: number;
  throttleEnabled: boolean;
  throttleDisabled?: GuardThrottleDisabled | undefined;
  observe(): Promise<PassiveReading>;
  probe(): Promise<number | GuardProbeFailure | undefined>;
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

function minimumFor(thresholds: GuardThresholds, source: string): number | undefined {
  const minimums = thresholds.minDecodeTps;
  return minimums !== undefined && Object.hasOwn(minimums, source) ? minimums[source] : undefined;
}

// The oldest reference sample time each source keeps: thirty minutes behind its
// newest one, or its newest few if those reach further back.
function referenceCutoffs(samples: readonly Sample[]): Map<string, number> {
  const times = new Map<string, number[]>();
  for (const s of samples) {
    if (!s.baseline) continue;
    const list = times.get(s.source);
    if (list === undefined) times.set(s.source, [s.at]);
    else list.push(s.at);
  }
  const cutoffs = new Map<string, number>();
  for (const [source, list] of times) {
    list.sort((a, b) => b - a);
    cutoffs.set(
      source,
      Math.min(
        (list[0] ?? 0) - GUARD_BASELINE_WINDOW_MS,
        list[GUARD_MIN_BASELINE_SAMPLES - 1] ?? -Infinity,
      ),
    );
  }
  return cutoffs;
}

// Window samples age out after the window. Baseline samples age out only behind
// newer baseline samples of the same source, and its newest few always stay, so a
// reference learned with no lease active survives any length of sandbox use and
// sparse zero-lease samples refresh it instead of erasing it.
function prune(state: GuardState, now: number, thresholds: GuardThresholds): Sample[] {
  for (const [source, at] of state.lastSeen)
    if (now - at > GUARD_BASELINE_STALE_MS) state.lastSeen.delete(source);
  const cutoffs = referenceCutoffs(state.samples);
  const kept = state.samples.filter(
    (s) =>
      state.lastSeen.has(s.source) &&
      (s.baseline
        ? s.at >= (cutoffs.get(s.source) ?? -Infinity)
        : now - s.at <= thresholds.windowS * 1000),
  );
  // Each kind keeps its newest half of the bound, so neither a busy reference
  // period nor a busy leased period can evict the other.
  const references = kept.filter((s) => s.baseline).length;
  const excess = {
    reference: references - GUARD_MAX_SAMPLES / 2,
    window: kept.length - references - GUARD_MAX_SAMPLES / 2,
  };
  return kept.filter((s) => {
    const kind = s.baseline ? "reference" : "window";
    if (excess[kind] <= 0) return true;
    excess[kind]--;
    return false;
  });
}

interface SourceMeasurement {
  median: number;
  ratio: number | undefined;
  low: boolean;
}

function measureSource(
  samples: readonly Sample[],
  source: string,
  now: number,
  thresholds: GuardThresholds,
): SourceMeasurement | undefined {
  const base = samples.filter((s) => s.source === source && s.baseline).map((s) => s.decodeTps);
  const window = samples
    .filter((s) => s.source === source && now - s.at <= thresholds.windowS * 1000)
    .map((s) => s.decodeTps);
  const referenced = base.length >= GUARD_MIN_BASELINE_SAMPLES;
  const minimum = minimumFor(thresholds, source);
  if (window.length === 0 || (!referenced && minimum === undefined)) return undefined;
  const median = quantile(window, 0.5);
  return {
    median,
    ratio: referenced ? median / quantile(base, GUARD_BASELINE_QUANTILE) : undefined,
    low: minimum !== undefined && median < minimum,
  };
}

function hasReferenceFor(samples: readonly Sample[], source: string): boolean {
  return (
    samples.filter((s) => s.source === source && s.baseline).length >= GUARD_MIN_BASELINE_SAMPLES
  );
}

function measure(state: GuardState, now: number, thresholds: GuardThresholds): Measurement {
  state.samples = prune(state, now, thresholds);
  const ratios: number[] = [];
  let belowMinimum = 0;
  let hasReference = false;
  state.probes = [];
  for (const source of new Set(state.samples.map((s) => s.source))) {
    hasReference ||= hasReferenceFor(state.samples, source);
    const result = measureSource(state.samples, source, now, thresholds);
    if (result === undefined) continue;
    if (result.low) belowMinimum++;
    if (result.ratio !== undefined) ratios.push(result.ratio);
    if (/^[A-Za-z0-9._-]{1,128}$/.test(source))
      state.probes.push({
        workload: source,
        value: Math.round(result.median * 1000) / 1000,
        ok:
          !result.low &&
          (result.ratio === undefined ||
            result.ratio + GUARD_RATIO_EPSILON >= thresholds.closedBelow),
      });
  }
  return { ratio: ratios.length ? Math.min(...ratios) : undefined, belowMinimum, hasReference };
}

function historyDelivery(recorder?: GuardHistoryRecorder): {
  send(event: GuardHistoryTick): void;
  loss(): number;
  pending(): boolean;
} {
  let busy = false;
  let loss = 0;
  return {
    loss: () => loss,
    pending: () => busy,
    send(event): void {
      if (!recorder) return;
      if (busy) {
        loss++;
        return;
      }
      busy = true;
      event.lostBefore = loss;
      loss = 0;
      setTimeout(() => {
        void Promise.resolve()
          .then(() => recorder.record(event))
          .catch(() => {
            loss += event.lostBefore + 1;
          })
          .finally(() => {
            busy = false;
          });
      }, 0);
    },
  };
}

function recordSample(
  evidence: GuardHistoryTick | undefined,
  kind: "passive" | "probe",
  source: string,
  decodeTps: number | undefined,
): void {
  if (!evidence) return;
  if (
    decodeTps === undefined ||
    !Number.isFinite(decodeTps) ||
    decodeTps <= 0 ||
    source.length > 1024 ||
    evidence.samples.length >= GUARD_MAX_SAMPLES
  ) {
    evidence.gap = true;
    return;
  }
  evidence.samples.push({ kind, source, decodeTps, measurementTimeMs: null, intervalSlot: null });
}

type PendingSample = { source: string; decodeTps: number; spanTicks: number };

function createCollector(
  deps: DecodeGuardDependencies,
  getPorts: () => GuardPorts | undefined,
  wantsReference: (now: number) => boolean,
  probed: (result: number | GuardProbeFailure | undefined) => number | undefined,
): {
  readLeases(evidence?: GuardHistoryTick): Promise<readonly GuardLease[] | undefined>;
  collect(
    now: number,
    leases: readonly GuardLease[] | undefined,
    evidence?: GuardHistoryTick,
  ): Promise<{ reading: PassiveReading; pending: PendingSample[] }>;
} {
  let lastProbeAt = -Infinity;
  async function readLeases(
    evidence?: GuardHistoryTick,
  ): Promise<readonly GuardLease[] | undefined> {
    const ports = getPorts();
    // Before start there is no sandbox service, so no lease can be active.
    if (ports === undefined) return [];
    try {
      return await ports.leases.active();
    } catch {
      if (evidence) {
        evidence.gap = true;
        evidence.error = "leases-failed";
      }
      return undefined;
    }
  }
  // Samples wait for the closing lease snapshot, which decides whether they join the reference.
  async function collect(
    now: number,
    leases: readonly GuardLease[] | undefined,
    evidence?: GuardHistoryTick,
  ): Promise<{ reading: PassiveReading; pending: PendingSample[] }> {
    const reading = await deps.observe();
    const pending: PendingSample[] = [];
    for (const sample of reading.samples) {
      pending.push({ ...sample, spanTicks: sample.spanTicks ?? 1 });
      recordSample(evidence, "passive", sample.source, sample.decodeTps);
    }
    if (
      !reading.traffic &&
      now - lastProbeAt >= GUARD_PROBE_INTERVAL_MS &&
      ((leases?.length ?? 0) > 0 || (leases?.length === 0 && wantsReference(now)))
    ) {
      lastProbeAt = now;
      const value = probed(await deps.probe());
      recordSample(evidence, "probe", GUARD_PROBE_SOURCE, value);
      // The previous tick must also have held no lease, so a lease that just ended
      // does not linger in the reference.
      if (value !== undefined)
        pending.push({ source: GUARD_PROBE_SOURCE, decodeTps: value, spanTicks: 1 });
    }
    return { reading, pending };
  }
  return { readLeases, collect };
}

function newEvidence(
  now: number,
  band: GuardBand,
  quota: number,
  applied: number | undefined,
): GuardHistoryTick {
  return {
    observedAtMs: now,
    samples: [],
    preBand: band,
    postBand: band,
    ratio: null,
    conditions: [],
    probeFailures: 0,
    configuredQuota: quota,
    desiredQuota: null,
    lastAppliedQuota: applied ?? null,
    gap: false,
    error: null,
    lostBefore: 0,
    attribution: { leaseId: null, activeLeases: null, reason: "leases-unknown" },
  };
}

// A tick's window is bounded by lease snapshots; attribute its samples only
// when every boundary held the same single lease. A lease acquired and released
// entirely between two snapshots cannot be observed from snapshots.
function attributeWindow(
  previous: { leaseId: string; atMs: number } | undefined,
  opening: readonly GuardLease[] | undefined,
  closing: readonly GuardLease[] | undefined,
  now: number,
): GuardHistoryTick["attribution"] {
  if (opening === undefined || closing === undefined)
    return { leaseId: null, activeLeases: closing?.length ?? null, reason: "leases-unknown" };
  const activeLeases = closing.length;
  const leaseId = closing[0]?.leaseId;
  if (activeLeases !== 1 || leaseId === undefined)
    return {
      leaseId: null,
      activeLeases,
      reason: activeLeases === 0 ? "no-lease" : "multiple-leases",
    };
  if (opening.length !== 1 || opening[0]?.leaseId !== leaseId)
    return {
      leaseId: null,
      activeLeases,
      reason: opening.length > 1 ? "multiple-leases" : "lease-changed",
    };
  if (previous === undefined || now - previous.atMs > 2 * GUARD_SAMPLE_INTERVAL_MS)
    return { leaseId: null, activeLeases, reason: "window-unbounded" };
  if (previous.leaseId !== leaseId) return { leaseId: null, activeLeases, reason: "lease-changed" };
  return { leaseId, activeLeases, reason: "single-lease" };
}

// close() returns how many ticks in a row, this one included, had no lease at either
// snapshot. The time before the first tick counts as one: the guard starts with the
// sandbox service, and a lease still active then shows in the first tick's snapshots.
function createWindowTracker(
  deps: DecodeGuardDependencies,
  ports: () => GuardPorts | undefined,
): {
  close(
    now: number,
    opening: readonly GuardLease[] | undefined,
    evidence: GuardHistoryTick | undefined,
  ): Promise<number>;
  clear(): void;
} {
  let windowLease: { leaseId: string; atMs: number } | undefined;
  let zeroLeaseTicks = 1;
  let lastTickAt: number | undefined;
  async function readClosing(): Promise<readonly GuardLease[] | undefined> {
    const current = ports();
    if (current === undefined) return [];
    try {
      return await current.leases.active();
    } catch {
      return undefined;
    }
  }
  return {
    clear(): void {
      windowLease = undefined;
      zeroLeaseTicks = 0;
    },
    async close(now, opening, evidence): Promise<number> {
      const contiguous = lastTickAt === undefined || now - lastTickAt <= GUARD_REFERENCE_GAP_MS;
      lastTickAt = now;
      // Without history the closing read is needed only while the tick can still count as zero-lease.
      const closing =
        evidence !== undefined || opening?.length === 0 ? await readClosing() : undefined;
      zeroLeaseTicks =
        opening?.length === 0 && closing?.length === 0 ? (contiguous ? zeroLeaseTicks : 0) + 1 : 0;
      if (evidence === undefined) return zeroLeaseTicks;
      evidence.attribution = attributeWindow(windowLease, opening, closing, now);
      windowLease =
        closing?.length === 1 && closing[0] !== undefined
          ? { leaseId: closing[0].leaseId, atMs: deps.nowMs() }
          : undefined;
      return zeroLeaseTicks;
    },
  };
}

function createProbeTracker(): {
  probed(result: number | GuardProbeFailure | undefined): number | undefined;
  failures(): number;
  failure(): string | undefined;
} {
  let failures = 0;
  let failure: string | undefined;
  return {
    failures: () => failures,
    failure: () => failure,
    probed(result): number | undefined {
      if (typeof result === "number" && Number.isFinite(result) && result > 0) {
        failure = undefined;
        return result;
      }
      const reason =
        typeof result === "object" && /^[a-z0-9-]{1,64}$/.test(result.failure)
          ? result.failure
          : typeof result === "number"
            ? "invalid-reading"
            : "no-reading";
      failures++;
      if (reason !== failure) console.warn(`[sandbox] guard probe failed: ${reason}`);
      failure = reason;
      return undefined;
    },
  };
}

function isMeasured(measurement: Measurement): boolean {
  return measurement.ratio !== undefined || measurement.belowMinimum > 0;
}

function createBandController(
  deps: DecodeGuardDependencies,
  probes: ReturnType<typeof createProbeTracker>,
): {
  band(): GuardBand;
  conditions(): readonly GuardCondition[];
  begin(now: number): void;
  decide(
    now: number,
    measurement: Measurement,
    leases: readonly GuardLease[] | undefined,
    reading: PassiveReading,
  ): boolean;
  preemptDue(now: number, measurement: Measurement): boolean;
} {
  let band: GuardBand = GUARD_INITIAL_BAND;
  let closedSince: number | undefined;
  let blindTicks = 0;
  let firstTickAt: number | undefined;
  let measuredAt: number | undefined;
  let conditions: GuardCondition[] = [];
  function unmeasuredBand(hasReference: boolean): GuardBand {
    // Leased load that cannot be measured fails toward protecting inference.
    if (band === "open") return blindTicks >= GUARD_BLIND_TICKS ? "throttled" : "open";
    // A held reference keeps the band until a window sample can be compared with it.
    if (hasReference) return band;
    // Nothing is left to justify the band, so fall back to the unmeasured state.
    return blindTicks > 0 ? "throttled" : GUARD_INITIAL_BAND;
  }
  function describe(
    now: number,
    measurement: Measurement,
    leased: boolean,
    reading: PassiveReading,
  ): void {
    const measured = isMeasured(measurement);
    conditions = [];
    if (!measured && leased && blindTicks > 0)
      conditions.push({
        name: `blind:${measurement.hasReference ? "no-sample" : "no-reference"}`,
        value: blindTicks,
      });
    if (!measured && band !== "open")
      conditions.push({
        name: `${band}-no-ratio`,
        value: Math.round((now - (measuredAt ?? firstTickAt ?? now)) / 1000),
      });
    if (measurement.belowMinimum > 0)
      conditions.push({ name: "below-minimum", value: measurement.belowMinimum });
    if ((reading.unauthorized ?? 0) > 0)
      conditions.push({ name: "engine-unauthorized", value: reading.unauthorized ?? 0 });
    const failure = probes.failure();
    if (failure !== undefined)
      conditions.push({ name: `probe-failed:${failure}`, value: probes.failures() });
    if (!deps.throttleEnabled && deps.throttleDisabled !== undefined)
      conditions.push({ name: `throttle-disabled:${deps.throttleDisabled}`, value: 0 });
  }
  function nextFor(
    now: number,
    measurement: Measurement,
    leased: boolean,
    traffic: boolean,
  ): GuardBand {
    if (isMeasured(measurement)) {
      blindTicks = 0;
      measuredAt = now;
      return measurement.ratio === undefined || measurement.belowMinimum > 0
        ? "closed"
        : nextBand(band, measurement.ratio, deps.thresholds);
    }
    if (!leased) blindTicks = 0;
    else if (traffic) blindTicks++;
    return unmeasuredBand(measurement.hasReference);
  }
  return {
    band: () => band,
    conditions: () => conditions,
    begin(now): void {
      firstTickAt ??= now;
    },
    decide(now, measurement, leases, reading): boolean {
      const leased = leases === undefined || leases.length > 0;
      const next = nextFor(now, measurement, leased, reading.traffic);
      const changed = next !== band;
      if (changed) {
        band = next;
        closedSince = next === "closed" ? now : undefined;
      }
      describe(now, measurement, leased, reading);
      return changed;
    },
    preemptDue(now, measurement): boolean {
      return (
        isMeasured(measurement) &&
        band === "closed" &&
        closedSince !== undefined &&
        now - closedSince >= deps.thresholds.preemptAfterS * 1000
      );
    },
  };
}

function createQuotaControl(deps: DecodeGuardDependencies): {
  quotaFor(band: GuardBand): number;
  applied(): number | undefined;
  reconcile(band: GuardBand): Promise<void>;
  restore(): Promise<void>;
} {
  let appliedQuota: number | undefined;
  function quotaFor(value: GuardBand): number {
    return value === "open"
      ? deps.cpuQuotaPct
      : Math.max(1, Math.floor(deps.cpuQuotaPct * GUARD_THROTTLE_FACTOR));
  }
  return {
    quotaFor,
    applied: () => appliedQuota,
    async reconcile(band): Promise<void> {
      const desired = quotaFor(band);
      if (deps.throttleEnabled && desired !== appliedQuota && (await deps.setQuota(desired)))
        appliedQuota = desired;
    },
    async restore(): Promise<void> {
      if (!deps.throttleEnabled || appliedQuota === deps.cpuQuotaPct) return;
      try {
        await deps.setQuota(deps.cpuQuotaPct);
      } catch {
        /* Shutdown remains best effort. */
      }
    },
  };
}

async function preemptLeases(
  ports: GuardPorts | undefined,
  leases: readonly GuardLease[],
): Promise<void> {
  for (const lease of leases) {
    if (!lease.preemptible) continue;
    try {
      await ports?.leases.preempt(lease);
    } catch {
      /* Continue with other leases. */
    }
  }
}

export function createDecodeGuard(deps: DecodeGuardDependencies): DecodeGuard {
  let ports: GuardPorts | undefined;
  let cancel: (() => void) | undefined;
  let inFlight: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  const history = historyDelivery(deps.history);
  const window = createWindowTracker(deps, () => ports);
  const probes = createProbeTracker();
  const bands = createBandController(deps, probes);
  const quota = createQuotaControl(deps);
  const state: GuardState = { samples: [], probes: [], lastSeen: new Map() };
  const add = (now: number, source: string, decodeTps: number, baseline: boolean): void => {
    if (!Number.isFinite(decodeTps) || decodeTps <= 0) return;
    state.samples.push({ at: now, source, decodeTps, baseline });
    state.lastSeen.set(source, now);
  };
  // With no lease active the probe runs only to learn or re-learn its reference.
  function wantsReference(now: number): boolean {
    if (bands.band() !== "open") return true;
    const reference = state.samples.filter((s) => s.source === GUARD_PROBE_SOURCE && s.baseline);
    return (
      reference.length < GUARD_MIN_BASELINE_SAMPLES ||
      now - Math.max(...reference.map((s) => s.at)) > GUARD_REFERENCE_REFRESH_MS
    );
  }
  const collector = createCollector(
    deps,
    () => ports,
    wantsReference,
    (result) => probes.probed(result),
  );
  function finish(evidence: GuardHistoryTick | undefined, ratio: number | null): void {
    if (!evidence) return;
    const band = bands.band();
    evidence.postBand = band;
    evidence.ratio = ratio;
    evidence.conditions = [...bands.conditions()];
    evidence.probeFailures = probes.failures();
    evidence.desiredQuota = quota.quotaFor(band);
    evidence.lastAppliedQuota = quota.applied() ?? null;
    evidence.gap ||= evidence.samples.length === 0;
    history.send(evidence);
  }
  async function run(): Promise<void> {
    const now = deps.nowMs();
    const evidence = deps.history
      ? newEvidence(now, bands.band(), deps.cpuQuotaPct, quota.applied())
      : undefined;
    bands.begin(now);
    let ratio: number | null = null;
    try {
      const leases = await collector.readLeases(evidence);
      const { reading, pending } = await collector.collect(now, leases, evidence);
      // A sample joins the reference only if every tick its interval spans held no lease.
      const zeroLeaseTicks = await window.close(now, leases, evidence);
      for (const s of pending) add(now, s.source, s.decodeTps, s.spanTicks < zeroLeaseTicks);
      const measurement = measure(state, now, deps.thresholds);
      ratio = measurement.ratio ?? null;
      if (bands.decide(now, measurement, leases, reading)) {
        try {
          ports?.wake();
        } catch {
          /* Wake is advisory. */
        }
      }
      await quota.reconcile(bands.band());
      if (bands.preemptDue(now, measurement)) await preemptLeases(ports, leases ?? []);
    } catch (error) {
      window.clear();
      if (evidence) {
        evidence.error = "tick-failed";
        evidence.gap = true;
      }
      throw error;
    } finally {
      finish(evidence, ratio);
    }
  }
  function tick(): Promise<void> {
    return (inFlight ??= run().finally(() => {
      inFlight = undefined;
    }));
  }
  return {
    band: () => bands.band(),
    probes: () => [
      ...state.probes,
      ...bands.conditions().map(({ name, value }) => ({
        workload: `${GUARD_CONDITION_PREFIX}${name}`,
        value,
        ok: false,
      })),
    ],
    tick,
    historyLoss: () => history.loss(),
    historyPending: () => history.pending(),
    probeFailures: () => probes.failures(),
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
        await quota.restore();
      })());
    },
  };
}
