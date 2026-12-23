import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import {
  createDecodeGuard,
  type DecodeGuard,
  type GuardHistoryTick,
} from "../src/sandbox/decode-guard.js";
import { createGuardHistory } from "../src/sandbox/decode-history.js";

const thresholds = { windowS: 60, openAtOrAbove: 0.92, closedBelow: 0.85, preemptAfterS: 120 };
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
function makeGuard(history?: { record(tick: GuardHistoryTick): void | Promise<void> }): {
  guard: DecodeGuard;
  quotas: number[];
  setNow(n: number): void;
  setValue(n: number): void;
  fail(): void;
} {
  let now = 0;
  let value = 100;
  let fail = false;
  const quotas: number[] = [];
  const guard = createDecodeGuard({
    thresholds,
    ...(history === undefined ? {} : { history }),
    cpuQuotaPct: 400,
    throttleEnabled: true,
    observe: () =>
      fail
        ? Promise.reject(new Error("private"))
        : Promise.resolve({ samples: [{ source: "work", decodeTps: value }], traffic: true }),
    probe: () => Promise.resolve(undefined),
    setQuota: (n) => {
      quotas.push(n);
      return Promise.resolve(true);
    },
    nowMs: () => now,
  });
  return {
    guard,
    quotas,
    setNow: (n: number): void => {
      now = n;
    },
    setValue: (n: number): void => {
      value = n;
    },
    fail: (): void => {
      fail = true;
    },
  };
}

// Kills: missing-tick-history, changed-control, inferred-attribution
test("records actual ticks without changing decisions or inventing attribution", async () => {
  const events: GuardHistoryTick[] = [];
  const a = makeGuard({
    record: (event) => {
      events.push(event);
    },
  });
  const b = makeGuard();
  for (let i = 0; i < 3; i++) {
    await a.guard.tick();
    await b.guard.tick();
    await flush();
  }
  a.setNow(61000);
  b.setNow(61000);
  a.setValue(80);
  b.setValue(80);
  await a.guard.tick();
  await b.guard.tick();
  await flush();
  expect(a.guard.band()).toBe(b.guard.band());
  expect(a.quotas).toEqual(b.quotas);
  expect(events.at(-1)).toMatchObject({
    observedAtMs: 61000,
    preBand: "open",
    postBand: "closed",
    configuredQuota: 400,
    desiredQuota: 200,
    lastAppliedQuota: 200,
    samples: [
      {
        kind: "passive",
        source: "work",
        decodeTps: 80,
        measurementTimeMs: null,
        intervalSlot: null,
      },
    ],
  });
});

// Kills: error-not-recorded, recorder-failure-propagates, overflow-silent
test("isolates recorder failures and reports dropped ticks", async () => {
  let release: (() => void) | undefined;
  const events: GuardHistoryTick[] = [];
  const f = makeGuard({
    record: (event) => {
      events.push(event);
      return events.length === 1
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : Promise.reject(new Error("write"));
    },
  });
  await f.guard.tick();
  await flush();
  await f.guard.tick();
  await f.guard.tick();
  expect(f.guard.historyLoss()).toBe(2);
  expect(f.guard.historyPending()).toBe(true);
  release?.();
  await flush();
  f.fail();
  let error: unknown;
  try {
    await f.guard.tick();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  await flush();
  expect(events[1]).toMatchObject({ gap: true, error: "tick-failed", lostBefore: 2 });
  expect(f.guard.historyLoss()).toBe(3);
  expect(f.guard.historyPending()).toBe(false);
});

// Kills: timestamp-tie, window-inclusive-end, retention-silent, acceptance, restart-hydrates
test("queries ordered half-open windows, reports retention and never hydrates a guard", async () => {
  const db = new Database(":memory:");
  const history = createGuardHistory(db, 3);
  const f = makeGuard(history);
  for (const n of [0, 1, 1, 2]) {
    f.setNow(n);
    f.setValue(100 + history.query(0, 3, 3).ticks.length);
    await f.guard.tick();
    await flush();
  }
  const result = history.query(1, 2, 1);
  expect(result).toMatchObject({
    truncated: true,
    retainedLoss: 1,
    complete: false,
    eligibleForD39: false,
  });
  expect(result.ticks).toHaveLength(1);
  expect(history.query(1, 2, 3).ticks.map((t) => t.samples[0]?.decodeTps)).toEqual([101, 102]);
  const prior = result.ticks[0];
  if (!prior) throw new Error("missing tick");
  await history.record({ ...prior, lostBefore: 5 });
  for (let i = 0; i < 3; i++) await history.record({ ...prior, lostBefore: 0 });
  expect(history.query(0, 3, 3).recordedLoss).toBe(5);
  expect(makeGuard(createGuardHistory(db, 3)).guard.band()).toBe("open");
  db.close();
});

// Kills: probe-provenance, missing-gap
test("records probes and empty observations", async () => {
  const events: GuardHistoryTick[] = [];
  let probe = false;
  const guard = createDecodeGuard({
    thresholds,
    cpuQuotaPct: 400,
    throttleEnabled: false,
    history: {
      record: (event) => {
        events.push(event);
      },
    },
    observe: () => Promise.resolve({ samples: [], traffic: !probe }),
    probe: () => Promise.resolve(42),
    setQuota: () => Promise.resolve(true),
    nowMs: () => 0,
    schedule: () => (): void => {
      return;
    },
  });
  guard.start({
    wake: (): void => {
      return;
    },
    leases: {
      active: () => Promise.resolve([{ leaseId: "a", client: "c", preemptible: true }]),
      preempt: () => Promise.resolve(),
    },
  });
  await guard.tick();
  await flush();
  probe = true;
  await guard.tick();
  await flush();
  expect(events[0]?.gap).toBe(true);
  expect(events[1]?.samples).toEqual([
    {
      kind: "probe",
      source: "decode-probe",
      decodeTps: 42,
      measurementTimeMs: null,
      intervalSlot: null,
    },
  ]);
  await guard.stop();
});
