import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import {
  createDecodeGuard,
  type DecodeGuard,
  GUARD_SAMPLE_INTERVAL_MS,
  type GuardHistoryTick,
  type GuardLease,
} from "../src/sandbox/decode-guard.js";
import * as decodeHistory from "../src/sandbox/decode-history.js";

const thresholds = { windowS: 60, openAtOrAbove: 0.92, closedBelow: 0.85, preemptAfterS: 120 };
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

const lease = (leaseId: string): GuardLease => ({ leaseId, client: "client", preemptible: true });
const leaseA = lease("lease-a");
const leaseB = lease("lease-b");

type Fixture = {
  guard: DecodeGuard;
  quotas: number[];
  setNow(n: number): void;
  setLeases(leases: readonly GuardLease[]): void;
  scriptReads(reads: readonly (readonly GuardLease[] | Error)[]): void;
  activeCalls(): number;
};

function fixture(recorder?: { record(tick: GuardHistoryTick): void | Promise<void> }): Fixture {
  let now = 0;
  let leases: readonly GuardLease[] = [];
  const scripted: (readonly GuardLease[] | Error)[] = [];
  let reads = 0;
  const quotas: number[] = [];
  const guard = createDecodeGuard({
    thresholds,
    ...(recorder === undefined ? {} : { history: recorder }),
    cpuQuotaPct: 400,
    throttleEnabled: true,
    observe: () =>
      Promise.resolve({ samples: [{ source: "work", decodeTps: 100 }], traffic: true }),
    probe: () => Promise.resolve(undefined),
    setQuota: (pct) => {
      quotas.push(pct);
      return Promise.resolve(true);
    },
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
      active: () => {
        reads += 1;
        const next = scripted.shift();
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? leases);
      },
      preempt: () => Promise.resolve(),
    },
  });
  return {
    guard,
    quotas,
    setNow: (n: number): void => {
      now = n;
    },
    setLeases: (value: readonly GuardLease[]): void => {
      leases = value;
    },
    scriptReads: (values: readonly (readonly GuardLease[] | Error)[]): void => {
      scripted.push(...values);
    },
    activeCalls: (): number => reads,
  };
}

// Kills: missing-attribution, first-lease-attribution, stale-window
test("attributes only windows bounded by the same single lease", async () => {
  const db = new Database(":memory:");
  const history = decodeHistory.createGuardHistory(db, 100);
  const f = fixture(history);
  const sequence: (readonly GuardLease[])[] = [
    [leaseA],
    [leaseA],
    [leaseA],
    [leaseA],
    [leaseA],
    [leaseA],
    [],
    [leaseB],
    [leaseB],
  ];
  for (const [index, leases] of sequence.entries()) {
    f.setNow(index * GUARD_SAMPLE_INTERVAL_MS);
    // The fourth tick observes the lease list changing mid-tick.
    if (index === 3) f.scriptReads([[leaseA], [leaseA, leaseB]]);
    else f.setLeases(leases);
    await f.guard.tick();
    await flush();
  }
  const result = history.query(0, sequence.length * GUARD_SAMPLE_INTERVAL_MS, 100);
  expect(result.ticks.map((tick) => tick.attribution)).toEqual([
    { leaseId: null, activeLeases: 1, reason: "window-unbounded" },
    { leaseId: "lease-a", activeLeases: 1, reason: "single-lease" },
    { leaseId: "lease-a", activeLeases: 1, reason: "single-lease" },
    { leaseId: null, activeLeases: 2, reason: "multiple-leases" },
    { leaseId: null, activeLeases: 1, reason: "window-unbounded" },
    { leaseId: "lease-a", activeLeases: 1, reason: "single-lease" },
    { leaseId: null, activeLeases: 0, reason: "no-lease" },
    { leaseId: null, activeLeases: 1, reason: "window-unbounded" },
    { leaseId: "lease-b", activeLeases: 1, reason: "single-lease" },
  ]);
  expect(result.attributedSamples).toBe(4);
  expect(result.unattributedSamples).toBe(5);
  expect(result.attributedByLease).toEqual({ "lease-a": 3, "lease-b": 1 });
  expect(history.leaseEligibility("lease-a", 0, 45000, 1)).toMatchObject({
    attributedSamples: 3,
    unattributedSamples: 5,
    status: "attributed-samples-present",
  });
  db.close();
});

// Kills: opening-only-attribution
test("lease changes within a tick are unattributed", async () => {
  const db = new Database(":memory:");
  const history = decodeHistory.createGuardHistory(db, 100);
  const f = fixture(history);
  f.setLeases([leaseA]);
  f.setNow(0);
  await f.guard.tick();
  await flush();
  f.scriptReads([[leaseA], [leaseB]]);
  f.setNow(5000);
  await f.guard.tick();
  await flush();
  f.setLeases([leaseB]);
  f.setNow(10000);
  await f.guard.tick();
  await flush();
  f.scriptReads([[leaseB], [leaseA, leaseB]]);
  f.setNow(15000);
  await f.guard.tick();
  await flush();
  const ticks = history.query(0, 20000, 100).ticks;
  expect(ticks.map((tick) => tick.attribution.reason)).toEqual([
    "window-unbounded",
    "lease-changed",
    "single-lease",
    "multiple-leases",
  ]);
  expect(ticks[1]?.attribution).toEqual({
    leaseId: null,
    activeLeases: 1,
    reason: "lease-changed",
  });
  db.close();
});

// Kills: closing-failure-fatal, closing-failure-sets-error
test("lease read failures are unattributed and do not change decisions", async () => {
  const db = new Database(":memory:");
  const history = decodeHistory.createGuardHistory(db, 100);
  const a = fixture(history);
  const b = fixture();
  a.setLeases([leaseA]);
  b.setLeases([leaseA]);
  for (const index of [0, 1, 2, 3, 4]) {
    a.setNow(index * GUARD_SAMPLE_INTERVAL_MS);
    b.setNow(index * GUARD_SAMPLE_INTERVAL_MS);
    if (index === 2) a.scriptReads([[leaseA], new Error("closing-unavailable")]);
    if (index === 3) a.scriptReads([new Error("opening-unavailable"), [leaseA]]);
    await a.guard.tick();
    await b.guard.tick();
    await flush();
  }
  const ticks = history.query(0, 25000, 100).ticks;
  expect(ticks[2]?.attribution).toEqual({
    leaseId: null,
    activeLeases: null,
    reason: "leases-unknown",
  });
  expect(ticks[2]?.error).toBeNull();
  expect(ticks[3]?.attribution).toEqual({
    leaseId: null,
    activeLeases: 1,
    reason: "leases-unknown",
  });
  expect(ticks[3]?.error).toBe("leases-failed");
  expect(ticks[4]?.attribution.reason).toBe("single-lease");
  expect(a.guard.band()).toBe(b.guard.band());
  expect(a.quotas).toEqual(b.quotas);
  db.close();
});

// Kills: unbounded-window-check
test("a gap longer than two sample intervals is unattributed", async () => {
  const db = new Database(":memory:");
  const history = decodeHistory.createGuardHistory(db, 100);
  const f = fixture(history);
  f.setLeases([leaseA]);
  for (const now of [0, 5000, 16000, 21000]) {
    f.setNow(now);
    await f.guard.tick();
    await flush();
  }
  const ticks = history.query(0, 21001, 100).ticks;
  expect(ticks.map((tick) => tick.attribution.reason)).toEqual([
    "window-unbounded",
    "single-lease",
    "window-unbounded",
    "single-lease",
  ]);
  db.close();
});

// Kills: eligibility-passes-empty, eligibility-reports-pass
test("eligibility reports insufficient attributed samples", async () => {
  const db = new Database(":memory:");
  const history = decodeHistory.createGuardHistory(db, 100);
  const f = fixture(history);
  f.setLeases([leaseA, leaseB]);
  for (const now of [0, 5000]) {
    f.setNow(now);
    await f.guard.tick();
    await flush();
  }
  f.setLeases([]);
  f.setNow(10000);
  await f.guard.tick();
  await flush();
  expect(history.leaseEligibility("lease-a", 0, 15000, 3)).toEqual({
    leaseId: "lease-a",
    attributedSamples: 0,
    unattributedSamples: 3,
    status: "insufficient-attributed-samples",
    complete: false,
    eligibleForD39: false,
  });
  const secondDb = new Database(":memory:");
  const secondHistory = decodeHistory.createGuardHistory(secondDb, 100);
  const g = fixture(secondHistory);
  g.setLeases([leaseA]);
  for (const now of [0, 5000, 10000, 15000]) {
    g.setNow(now);
    await g.guard.tick();
    await flush();
  }
  const eligible = secondHistory.leaseEligibility("lease-a", 0, 20000, 3);
  expect(eligible.attributedSamples).toBe(3);
  expect(eligible.status).toBe("attributed-samples-present");
  expect(eligible.eligibleForD39).toBe(false);
  expect(eligible.complete).toBe(false);
  expect(() => history.leaseEligibility("lease-a", Number.NaN, 1, 1)).toThrow(RangeError);
  expect(() => history.leaseEligibility("lease-a", 1, 0, 1)).toThrow(RangeError);
  expect(() => history.leaseEligibility("lease-a", 0, 1, 0)).toThrow(RangeError);
  db.close();
  secondDb.close();
});

// Kills: limit-scoped-counts
test("counts cover the whole window regardless of limit", async () => {
  const db = new Database(":memory:");
  const history = decodeHistory.createGuardHistory(db, 100);
  const f = fixture(history);
  f.setLeases([leaseA]);
  for (const now of [0, 5000, 10000, 15000]) {
    f.setNow(now);
    await f.guard.tick();
    await flush();
  }
  const result = history.query(0, 20000, 1);
  expect(result.truncated).toBe(true);
  expect(result.ticks).toHaveLength(1);
  expect(result.attributedSamples).toBe(3);
  expect(result.unattributedSamples).toBe(1);
  expect(result.attributedByLease).toEqual({ "lease-a": 3 });
  db.close();
});

// Kills: handle-leaks-db, path-collision
test("production history helpers", async () => {
  expect(decodeHistory.guardHistoryPath("/x/state/leases.sqlite")).toBe(
    "/x/state/guard-history.sqlite",
  );
  const db = new Database(":memory:");
  let stopped = false;
  let stopSawOpenDb = false;
  const stub: DecodeGuard = {
    band: () => "open",
    probes: () => [],
    tick: () => Promise.resolve(),
    historyLoss: () => 0,
    historyPending: () => false,
    probeFailures: () => 0,
    start: (): void => {
      return;
    },
    stop: () => {
      db.query("SELECT 1").all();
      stopSawOpenDb = true;
      stopped = true;
      return Promise.resolve();
    },
  };
  const handle = decodeHistory.withGuardHistory(stub, db);
  handle.start({
    wake: (): void => {
      return;
    },
    leases: { active: () => Promise.resolve([]), preempt: () => Promise.resolve() },
  });
  await handle.stop();
  expect(stopped).toBe(true);
  expect(stopSawOpenDb).toBe(true);
  expect(() => db.query("SELECT 1").all()).toThrow();
  const failingClose = {
    close: () => {
      throw new Error("close-failed");
    },
  } as unknown as Database;
  await decodeHistory
    .withGuardHistory({ ...stub, stop: () => Promise.resolve() }, failingClose)
    .stop();
});

// Kills: extra-lease-reads
test("guard without a recorder does not take extra lease reads", async () => {
  const f = fixture();
  f.setLeases([leaseA]);
  for (const now of [0, 5000, 10000]) {
    f.setNow(now);
    await f.guard.tick();
  }
  expect(f.activeCalls()).toBe(3);
  const db = new Database(":memory:");
  const history = decodeHistory.createGuardHistory(db, 100);
  const g = fixture(history);
  g.setLeases([leaseA]);
  for (const now of [0, 5000, 10000]) {
    g.setNow(now);
    await g.guard.tick();
    await flush();
  }
  expect(g.activeCalls()).toBe(6);
  db.close();
});
