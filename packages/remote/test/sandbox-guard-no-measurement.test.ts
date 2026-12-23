import { expect, spyOn, test } from "bun:test";

import type { InferenceObservations } from "../src/workload/inference-observations.js";

import {
  createDecodeGuard,
  type DecodeGuard,
  GUARD_BASELINE_STALE_MS,
  GUARD_BLIND_TICKS,
  GUARD_SAMPLE_INTERVAL_MS,
  type GuardHistoryTick,
  type GuardLease,
  type PassiveReading,
} from "../src/sandbox/decode-guard.js";
import { createPassiveObserver } from "../src/sandbox/guard-signals.js";

const thresholds = { windowS: 60, openAtOrAbove: 0.92, closedBelow: 0.85, preemptAfterS: 120 };
const lease: GuardLease = { leaseId: "a", client: "c", preemptible: true };
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

type Harness = {
  guard: DecodeGuard;
  preempted: string[];
  history: GuardHistoryTick[];
  now(): number;
  skip(ms: number): void;
  setLeases(value: readonly GuardLease[]): void;
  advance(ticks: number): Promise<void>;
  step(ticks: number): Promise<void>;
};

function harness(
  observe: () => Promise<PassiveReading>,
  minDecodeTps?: Record<string, number>,
  probe: () => Promise<number | undefined> = () => Promise.resolve(undefined),
): Harness {
  let now = 0;
  let leases: readonly GuardLease[] = [];
  const preempted: string[] = [];
  const history: GuardHistoryTick[] = [];
  const guard = createDecodeGuard({
    thresholds: minDecodeTps === undefined ? thresholds : { ...thresholds, minDecodeTps },
    history: {
      record: (tick) => {
        history.push(tick);
      },
    },
    cpuQuotaPct: 400,
    throttleEnabled: true,
    observe,
    probe,
    setQuota: () => Promise.resolve(true),
    nowMs: () => now,
    schedule: () => (): void => {
      return;
    },
  });
  guard.start({
    wake: (): void => {
      return;
    },
    leases: {
      active: () => Promise.resolve(leases),
      preempt: (value) => {
        preempted.push(value.leaseId);
        return Promise.resolve();
      },
    },
  });
  return {
    guard,
    preempted,
    history,
    now: () => now,
    skip: (ms): void => {
      now += ms;
    },
    setLeases: (value): void => {
      leases = value;
    },
    async advance(ticks): Promise<void> {
      for (let i = 0; i < ticks; i++) {
        await guard.tick();
        await flush();
        now += GUARD_SAMPLE_INTERVAL_MS;
      }
    },
    // Ticks without waiting for history delivery, for long runs that assert no history.
    async step(ticks): Promise<void> {
      for (let i = 0; i < ticks; i++) {
        await guard.tick();
        now += GUARD_SAMPLE_INTERVAL_MS;
      }
    },
  };
}

function modelRun(
  counters: { predictedTokens: number; predictedSeconds: number } | null,
  slots: "busy" | "unavailable",
): InferenceObservations {
  return {
    sampledAt: "",
    nodeMemory: {} as InferenceObservations["nodeMemory"],
    workloads: [
      {
        workload: "chat",
        runs: null,
        capacity: null,
        slots:
          slots === "busy"
            ? [{ id: 0, state: 1, processing: true, nPast: null, nDecoded: null }]
            : null,
        queued: counters === null ? null : 0,
        ...(counters === null ? {} : { engineCounters: { ...counters, processing: 1 } }),
      },
    ],
  };
}

const blind = (workload: string): { workload: string; ok: false } => ({
  workload: `guard:blind:${workload}`,
  ok: false,
});
const entry = (
  guard: DecodeGuard,
  workload: string,
): { workload: string; value: number; ok: boolean } | undefined =>
  guard.probes().find((probe) => probe.workload === workload);

// A ModelRun that is never idle, decoding at rate() tok/s over each interval.
function busyModelRun(rate: () => number): () => Promise<PassiveReading> {
  let tokens = 0;
  let seconds = 0;
  return createPassiveObserver(() => {
    tokens += (rate() * GUARD_SAMPLE_INTERVAL_MS) / 1000;
    seconds += GUARD_SAMPLE_INTERVAL_MS / 1000;
    return Promise.resolve(
      modelRun({ predictedTokens: tokens, predictedSeconds: seconds }, "busy"),
    );
  });
}

test("a busy ModelRun with leases reaches closed and preempts", async () => {
  let rate = 100;
  const h = harness(busyModelRun(() => rate));
  await h.advance(4);
  expect(h.guard.band()).toBe("open");
  h.setLeases([lease]);
  rate = 70;
  await h.advance(4);
  expect(h.guard.band()).toBe("closed");
  expect(h.guard.probes()).toContainEqual({ workload: "chat", value: 70, ok: false });
  await h.advance(thresholds.preemptAfterS / (GUARD_SAMPLE_INTERVAL_MS / 1000) - 1);
  expect(h.preempted).toEqual([]);
  await h.advance(1);
  expect(h.preempted).toEqual(["a"]);
});

test("slots and metrics unavailable do not leave the band open", async () => {
  const h = harness(createPassiveObserver(() => Promise.resolve(modelRun(null, "unavailable"))));
  h.setLeases([lease]);
  await h.advance(GUARD_BLIND_TICKS - 1);
  expect(h.guard.band()).toBe("open");
  expect(entry(h.guard, "guard:blind:no-reference")).toEqual({
    ...blind("no-reference"),
    value: GUARD_BLIND_TICKS - 1,
  });
  await h.advance(1);
  expect(h.guard.band()).toBe("throttled");
  expect(h.history.at(-1)).toMatchObject({
    postBand: "throttled",
    ratio: null,
    conditions: [
      { name: "blind:no-reference", value: GUARD_BLIND_TICKS },
      { name: "throttled-no-ratio", value: 25 },
    ],
  });
  await h.advance(60);
  expect(h.guard.band()).toBe("throttled");
  expect(h.preempted).toEqual([]);
});

test("an observer failure under a lease counts as no measurement", async () => {
  const h = harness(createPassiveObserver(() => Promise.reject(new Error("unavailable"))));
  h.setLeases([lease]);
  await h.advance(GUARD_BLIND_TICKS);
  expect(h.guard.band()).toBe("throttled");
});

test("contention present before the first sample still trips", async () => {
  const contended = (): Promise<PassiveReading> =>
    Promise.resolve({ samples: [{ source: "chat", decodeTps: 50 }], traffic: true });
  const h = harness(contended);
  h.setLeases([lease]);
  await h.advance(GUARD_BLIND_TICKS);
  expect(h.guard.band()).toBe("throttled");
  expect(entry(h.guard, "guard:blind:no-reference")).toMatchObject(blind("no-reference"));

  const floored = harness(contended, { chat: 80 });
  floored.setLeases([lease]);
  await floored.advance(1);
  expect(floored.guard.band()).toBe("closed");
});

test("a throttled band without a reference holds while inference pauses under a lease", async () => {
  let traffic = true;
  const h = harness(() => Promise.resolve({ samples: [], traffic }));
  h.setLeases([lease]);
  await h.advance(GUARD_BLIND_TICKS);
  expect(h.guard.band()).toBe("throttled");
  traffic = false;
  await h.advance(2);
  expect(h.guard.band()).toBe("throttled");
  h.setLeases([]);
  await h.advance(1);
  expect(h.guard.band()).toBe("open");
  expect(h.guard.probes().filter((p) => /^guard:(?:blind|.*-no-ratio)/.test(p.workload))).toEqual(
    [],
  );
});

test("a held band reports its missing ratio", async () => {
  let value: number | undefined = 100;
  const h = harness(() =>
    Promise.resolve({
      samples: value === undefined ? [] : [{ source: "chat", decodeTps: value }],
      traffic: true,
    }),
  );
  await h.advance(3);
  h.setLeases([lease]);
  value = 70;
  await h.advance(4);
  expect(h.guard.band()).toBe("closed");
  value = undefined;
  await h.advance(14);
  expect(h.guard.band()).toBe("closed");
  expect(h.guard.probes()).toContainEqual({
    workload: "guard:closed-no-ratio",
    value: 10,
    ok: false,
  });
  expect(h.history.at(-1)?.conditions).toContainEqual({ name: "closed-no-ratio", value: 10 });
  expect(h.preempted).toEqual([]);
});

function closedOnChat(probe?: () => Promise<number | undefined>): {
  h: Harness;
  setValue(value: number | undefined): void;
  setTraffic(value: boolean): void;
} {
  let value: number | undefined = 100;
  let traffic = true;
  const h = harness(
    () =>
      Promise.resolve({
        samples: value === undefined ? [] : [{ source: "chat", decodeTps: value }],
        traffic,
      }),
    undefined,
    probe,
  );
  return {
    h,
    setValue: (next): void => {
      value = next;
    },
    setTraffic: (next): void => {
      traffic = next;
    },
  };
}

async function closeOnChat(f: ReturnType<typeof closedOnChat>): Promise<void> {
  await f.h.advance(3);
  f.h.setLeases([lease]);
  f.setValue(70);
  await f.h.advance(4);
  expect(f.h.guard.band()).toBe("closed");
  f.setValue(undefined);
}

test("a vanished baseline source does not stick closed forever under leased load", async () => {
  const f = closedOnChat();
  await closeOnChat(f);
  const lastSample = f.h.now() - GUARD_SAMPLE_INTERVAL_MS;
  f.h.skip(lastSample + GUARD_BASELINE_STALE_MS - f.h.now());
  await f.h.advance(1);
  expect(f.h.guard.band()).toBe("closed");
  await f.h.advance(1);
  expect(f.h.guard.band()).toBe("throttled");
  expect(entry(f.h.guard, "guard:blind:no-reference")).toMatchObject(blind("no-reference"));
  f.h.setLeases([]);
  await f.h.advance(1);
  expect(f.h.guard.band()).toBe("open");
  expect(f.h.preempted).toEqual([]);
});

test("a vanished baseline source reopens a closed band once no lease is active", async () => {
  const f = closedOnChat();
  await closeOnChat(f);
  f.h.setLeases([]);
  f.h.skip(thresholds.windowS * 1000);
  await f.h.advance(1);
  expect(f.h.guard.band()).toBe("closed");
  expect(f.h.history.at(-1)?.conditions).toEqual([{ name: "closed-no-ratio", value: 65 }]);
  f.h.skip(GUARD_BASELINE_STALE_MS);
  await f.h.advance(1);
  expect(f.h.guard.band()).toBe("open");
  expect(f.h.history.at(-1)).toMatchObject({ postBand: "open", ratio: null, conditions: [] });
});

test("a closed band re-measures with the probe once no lease is active and inference is idle", async () => {
  let probes = 0;
  const f = closedOnChat(() => {
    probes++;
    return Promise.resolve(100);
  });
  await closeOnChat(f);
  f.h.setLeases([]);
  f.setTraffic(false);
  await f.h.advance(13);
  expect(probes).toBeGreaterThanOrEqual(3);
  expect(f.h.guard.band()).toBe("open");
});

test("a lease-gap tick adds no reference and the clean reference survives the gaps", async () => {
  // rate is the decode rate over the interval that ends at the next tick.
  let rate = 100;
  const h = harness(busyModelRun(() => rate));
  await h.step(12);
  const leaseTicks = 300_000 / GUARD_SAMPLE_INTERVAL_MS;
  const bands: string[] = [];
  for (let cycle = 0; cycle < 8; cycle++) {
    h.setLeases([lease]);
    await h.step(1);
    rate = 50;
    await h.step(leaseTicks - 1);
    // The gap tick sees no lease, but its counter delta covers leased time.
    h.setLeases([]);
    await h.step(1);
    rate = 100;
    bands.push(h.guard.band());
  }
  expect(bands).toEqual(Array.from({ length: 8 }, () => "closed"));
  expect(entry(h.guard, "chat")).toEqual({ workload: "chat", value: 50, ok: false });
  expect(h.guard.probes().filter((p) => p.workload.startsWith("guard:blind"))).toEqual([]);
});

test("a sample enters the reference only when every tick it spans held no lease", async () => {
  let spanTicks: number | undefined;
  let value = 100;
  const h = harness(() =>
    Promise.resolve({
      samples: [
        { source: "chat", decodeTps: value, ...(spanTicks === undefined ? {} : { spanTicks }) },
      ],
      traffic: true,
    }),
  );
  const leasedAt50 = async (): Promise<void> => {
    h.skip(thresholds.windowS * 1000 + 1000);
    h.setLeases([lease]);
    value = 50;
    await h.advance(1);
    value = 100;
    h.setLeases([]);
  };
  h.setLeases([lease]);
  await h.advance(2);
  h.setLeases([]);
  // The first zero-lease tick follows a leased one, and a three-tick span reaches back to it.
  for (const span of [1, 3, 1, 1]) {
    spanTicks = span;
    await h.advance(1);
  }
  await leasedAt50();
  expect(h.guard.band()).toBe("open");
  expect(entry(h.guard, "guard:blind:no-reference")).toMatchObject(blind("no-reference"));
  spanTicks = 1;
  await h.advance(2);
  await leasedAt50();
  expect(h.guard.band()).toBe("closed");
});

test("an engine that refuses the guard's reads is reported in the offer, the history and a warning", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    let unauthorized = true;
    const refused = (): InferenceObservations => {
      const observation = modelRun(null, "unavailable");
      return {
        ...observation,
        workloads: observation.workloads.map((w) => ({
          ...w,
          ...(unauthorized ? { unauthorized } : {}),
        })),
      };
    };
    const h = harness(createPassiveObserver(() => Promise.resolve(refused())));
    h.setLeases([lease]);
    await h.advance(2);
    expect(entry(h.guard, "guard:engine-unauthorized")).toEqual({
      workload: "guard:engine-unauthorized",
      value: 1,
      ok: false,
    });
    expect(h.history.at(-1)?.conditions).toContainEqual({ name: "engine-unauthorized", value: 1 });
    const warnings = warn.mock.calls.map((call) => call.join(" "));
    expect(warnings.filter((line) => line.includes("unauthorized"))).toHaveLength(1);
    unauthorized = false;
    await h.advance(1);
    expect(entry(h.guard, "guard:engine-unauthorized")).toBeUndefined();
  } finally {
    warn.mockRestore();
  }
});
