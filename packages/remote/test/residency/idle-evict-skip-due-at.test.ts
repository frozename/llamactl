// Part of #519: when idle eviction skips a resident because it is NotDue or
// MinResidency, the skip row carries dueAtMs while that instant is still ahead
// of nowMs. The timestamp lets an operator distinguish a hold with a concrete
// release instant from a row that cannot become due on the snapshot's evidence;
// once nowMs has reached dueAtMs, or no finite dueAtMs exists, the skip stays
// bare. The implementation surface is accessed structurally so these tests fail
// by assertion at the pinned base, never by import or type error.
import type { ResidencyAuditEntry, ResidencySnapshot } from "@llamactl/core/residency/leases";
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { describe, expect, test } from "bun:test";

import type { ResidencyStateRecord, ResidencyStoreSnapshot } from "../../src/residency/store.js";

import * as procedures from "../../src/residency/procedures.js";

type IdleEvictionSnapshotRow = {
  workload: string;
  readySinceMs: number;
  lastActivityAtMs: number | null;
  idleSinceMs: number | null;
  activeLeaseCount: number;
  dueAtMs: number | null;
  due: boolean;
  minResidencyUntilMs?: number;
};

type IdleEvictionSnapshot =
  | { status: "disabled"; scope: string }
  | { status: "unavailable"; scope: string; reason: string }
  | {
      status: "available";
      scope: string;
      advisory: boolean;
      idleEvictSeconds: number;
      workloads: IdleEvictionSnapshotRow[];
    };

type ResidencyKnobs = {
  idleEvictSeconds?: number;
  minResidencySeconds?: number;
};

type FakeLeaseRegistry = {
  snapshot: (workload: string) => ResidencySnapshot;
  audit: () => ResidencyAuditEntry[];
  lastActivityAtMs?: (workload: string) => number;
};

type BuildIdleEvictionSnapshot = (input: {
  residency: ResidencyKnobs | null | undefined;
  servingNode: string | null;
  node: string;
  store: ResidencyStoreSnapshot;
  leaseRegistry: FakeLeaseRegistry | null;
  nowMs: number;
}) => IdleEvictionSnapshot;

type IdleEvictKind = "modelrun" | "modelhost";

type IdleEvictTarget = { workload: string; kind: IdleEvictKind };

type IdleEvictStopResult = { stopped: boolean; detail?: string };

type IdleEvictionResultRow = {
  workload: string;
  action: "would-evict" | "evicted" | "skipped";
  kind?: IdleEvictKind;
  idleSinceMs?: number;
  dueAtMs?: number;
  reason?: string;
  detail?: string;
};

type IdleEvictionRunResult =
  | { ok: false; reason: string }
  | { ok: true; dryRun: boolean; windowSeconds: number; rows: IdleEvictionResultRow[] };

type LeaseRegistryProbe = {
  snapshot: (workload: string) => ResidencySnapshot;
  lastActivityAtMs?: (workload: string) => number;
};

type RunIdleEviction = (input: {
  idleEviction: IdleEvictionSnapshot;
  leaseRegistry: LeaseRegistryProbe | null;
  nowMs: number;
  targets: readonly IdleEvictTarget[] | null;
  stop: (workload: string, kind: IdleEvictKind) => Promise<IdleEvictStopResult>;
}) => Promise<IdleEvictionRunResult>;

const NODE = "n";
const IDLE_SECONDS = 60;
const MIN_RESIDENCY_SECONDS = 600;
const NOW_MS = 61_000;
const MIN_UNTIL_MS = 600_000;

function requireSnapshotBuilder(): BuildIdleEvictionSnapshot {
  const build = (procedures as unknown as Record<string, unknown>)["buildIdleEvictionSnapshot"] as
    | BuildIdleEvictionSnapshot
    | undefined;
  expect(typeof build).toBe("function");
  return build!;
}

function requireRun(): RunIdleEviction {
  const run = (procedures as unknown as Record<string, unknown>)["runIdleEviction"] as
    | RunIdleEviction
    | undefined;
  expect(typeof run).toBe("function");
  return run!;
}

function lifecycleRow(
  model: string,
  state: ResidencyState,
  updatedAtMs: number,
): ResidencyStateRecord {
  return {
    model,
    group: null,
    state,
    ownerId: "o",
    incarnation: "i",
    fenceToken: 1,
    version: 1,
    updatedAtMs,
  };
}

function storeWithLifecycle(lifecycle: ResidencyStateRecord[]): ResidencyStoreSnapshot {
  return { path: "/p", present: true, nonterminal: [], lifecycle };
}

function fakeLeaseRegistry(opts?: { active?: readonly string[] }): FakeLeaseRegistry {
  const active = opts?.active ?? [];
  return {
    snapshot: (workload) => ({
      workload,
      phase: "open",
      epoch: 0,
      active: [...active],
      waiters: 0,
    }),
    audit: () => [],
    lastActivityAtMs: () => 0,
  };
}

function snapshotRow(
  workload: string,
  opts: {
    readySinceMs?: number;
    lastActivityAtMs?: number | null;
    idleSinceMs?: number | null;
    dueAtMs?: number | null;
    due?: boolean;
    minResidencyUntilMs?: number;
  } = {},
): IdleEvictionSnapshotRow {
  return {
    workload,
    readySinceMs: opts.readySinceMs ?? 0,
    lastActivityAtMs: opts.lastActivityAtMs === undefined ? 0 : opts.lastActivityAtMs,
    idleSinceMs: opts.idleSinceMs === undefined ? 0 : opts.idleSinceMs,
    activeLeaseCount: 0,
    dueAtMs: opts.dueAtMs === undefined ? IDLE_SECONDS * 1000 : opts.dueAtMs,
    due: opts.due ?? true,
    ...(opts.minResidencyUntilMs !== undefined
      ? { minResidencyUntilMs: opts.minResidencyUntilMs }
      : {}),
  };
}

function availableSnapshot(workloads: readonly IdleEvictionSnapshotRow[]): IdleEvictionSnapshot {
  return {
    status: "available",
    scope: "serving-process",
    advisory: true,
    idleEvictSeconds: IDLE_SECONDS,
    workloads: [...workloads],
  };
}

function recordingStop(
  calls: [string, IdleEvictKind][],
): (workload: string, kind: IdleEvictKind) => Promise<IdleEvictStopResult> {
  return (workload, kind) => {
    calls.push([workload, kind]);
    return Promise.resolve({ stopped: true });
  };
}

function rowsOf(result: IdleEvictionRunResult): IdleEvictionResultRow[] {
  return result.ok ? result.rows : [];
}

function rowFor(
  result: IdleEvictionRunResult,
  workload: string,
): IdleEvictionResultRow | undefined {
  return rowsOf(result).find((row) => row.workload === workload);
}

describe("runIdleEviction skip dueAtMs (#519)", () => {
  test("S1: a dry-run NotDue skip carries a still-ahead dueAtMs", async () => {
    const run = requireRun();
    const stops: [string, IdleEvictKind][] = [];
    const result = await run({
      idleEviction: availableSnapshot([snapshotRow("w", { due: false, dueAtMs: 120_000 })]),
      leaseRegistry: fakeLeaseRegistry(),
      nowMs: NOW_MS,
      targets: null,
      stop: recordingStop(stops),
    });
    expect(result).toMatchObject({ ok: true, dryRun: true, windowSeconds: IDLE_SECONDS });
    const row = rowFor(result, "w");
    expect(row).toBeDefined();
    expect(row!).toEqual({
      workload: "w",
      action: "skipped",
      reason: "NotDue",
      dueAtMs: 120_000,
    });
    expect(stops).toEqual([]);
  });

  test("S2: a dry-run MinResidency skip carries a still-ahead dueAtMs", async () => {
    const run = requireRun();
    const stops: [string, IdleEvictKind][] = [];
    const result = await run({
      idleEviction: availableSnapshot([
        snapshotRow("w", {
          due: false,
          dueAtMs: MIN_UNTIL_MS,
          minResidencyUntilMs: MIN_UNTIL_MS,
        }),
      ]),
      leaseRegistry: fakeLeaseRegistry(),
      nowMs: NOW_MS,
      targets: null,
      stop: recordingStop(stops),
    });
    expect(result).toMatchObject({ ok: true, dryRun: true, windowSeconds: IDLE_SECONDS });
    const row = rowFor(result, "w");
    expect(row).toBeDefined();
    expect(row!).toEqual({
      workload: "w",
      action: "skipped",
      reason: "MinResidency",
      dueAtMs: 600_000,
    });
    expect(stops).toEqual([]);
  });

  test("S3: a targeted wet NotDue skip carries a still-ahead dueAtMs", async () => {
    const run = requireRun();
    const stops: [string, IdleEvictKind][] = [];
    const result = await run({
      idleEviction: availableSnapshot([snapshotRow("w", { due: false, dueAtMs: 120_000 })]),
      leaseRegistry: fakeLeaseRegistry(),
      nowMs: NOW_MS,
      targets: [{ workload: "w", kind: "modelrun" }],
      stop: recordingStop(stops),
    });
    expect(result).toMatchObject({ ok: true, dryRun: false, windowSeconds: IDLE_SECONDS });
    const row = rowFor(result, "w");
    expect(row).toBeDefined();
    expect(row!).toEqual({
      workload: "w",
      action: "skipped",
      reason: "NotDue",
      dueAtMs: 120_000,
    });
    expect(stops).toEqual([]);
  });

  test("S4: a targeted wet MinResidency skip carries a still-ahead dueAtMs", async () => {
    const run = requireRun();
    const stops: [string, IdleEvictKind][] = [];
    const result = await run({
      idleEviction: availableSnapshot([
        snapshotRow("w", {
          due: false,
          dueAtMs: MIN_UNTIL_MS,
          minResidencyUntilMs: MIN_UNTIL_MS,
        }),
      ]),
      leaseRegistry: fakeLeaseRegistry(),
      nowMs: NOW_MS,
      targets: [{ workload: "w", kind: "modelrun" }],
      stop: recordingStop(stops),
    });
    expect(result).toMatchObject({ ok: true, dryRun: false, windowSeconds: IDLE_SECONDS });
    const row = rowFor(result, "w");
    expect(row).toBeDefined();
    expect(row!).toEqual({
      workload: "w",
      action: "skipped",
      reason: "MinResidency",
      dueAtMs: 600_000,
    });
    expect(stops).toEqual([]);
  });

  test("S5: the composed snapshot-to-run path carries the min-residency dueAtMs", async () => {
    const idleEviction = requireSnapshotBuilder()({
      residency: { idleEvictSeconds: IDLE_SECONDS, minResidencySeconds: MIN_RESIDENCY_SECONDS },
      servingNode: NODE,
      node: NODE,
      store: storeWithLifecycle([lifecycleRow("w", "ready", 0)]),
      leaseRegistry: fakeLeaseRegistry(),
      nowMs: NOW_MS,
    });
    const stops: [string, IdleEvictKind][] = [];
    const result = await requireRun()({
      idleEviction,
      leaseRegistry: fakeLeaseRegistry(),
      nowMs: NOW_MS,
      targets: null,
      stop: recordingStop(stops),
    });
    expect(result).toMatchObject({ ok: true, dryRun: true, windowSeconds: IDLE_SECONDS });
    const row = rowFor(result, "w");
    expect(row).toBeDefined();
    expect(row!).toEqual({
      workload: "w",
      action: "skipped",
      reason: "MinResidency",
      dueAtMs: 600_000,
    });
    expect(stops).toEqual([]);
  });
});

describe("runIdleEviction skip dueAtMs guards (#519)", () => {
  test("G1: a reached dueAtMs is omitted from dry and targeted wet skips", async () => {
    const run = requireRun();
    const input = {
      idleEviction: availableSnapshot([snapshotRow("w", { due: false, dueAtMs: 60_000 })]),
      leaseRegistry: fakeLeaseRegistry(),
      nowMs: NOW_MS,
    };
    const dryResult = await run({
      ...input,
      targets: null,
      stop: recordingStop([]),
    });
    const dryRow = rowFor(dryResult, "w");
    expect(dryRow).toBeDefined();
    expect(dryRow!).toEqual({ workload: "w", action: "skipped", reason: "NotDue" });
    expect("dueAtMs" in dryRow!).toBe(false);

    const stops: [string, IdleEvictKind][] = [];
    const wetResult = await run({
      ...input,
      targets: [{ workload: "w", kind: "modelrun" }],
      stop: recordingStop(stops),
    });
    const wetRow = rowFor(wetResult, "w");
    expect(wetRow).toBeDefined();
    expect(wetRow!).toEqual({ workload: "w", action: "skipped", reason: "NotDue" });
    expect("dueAtMs" in wetRow!).toBe(false);
    expect(stops).toEqual([]);
  });

  test("G2: a null dueAtMs is omitted from a NotDue skip", async () => {
    const run = requireRun();
    const result = await run({
      idleEviction: availableSnapshot([
        snapshotRow("w", {
          due: false,
          dueAtMs: null,
          idleSinceMs: null,
          lastActivityAtMs: null,
        }),
      ]),
      leaseRegistry: fakeLeaseRegistry(),
      nowMs: NOW_MS,
      targets: null,
      stop: recordingStop([]),
    });
    const row = rowFor(result, "w");
    expect(row).toBeDefined();
    expect(row!).toEqual({ workload: "w", action: "skipped", reason: "NotDue" });
    expect("dueAtMs" in row!).toBe(false);
  });

  test("G3: a due row still carries idleSinceMs and dueAtMs on would-evict", async () => {
    const run = requireRun();
    const result = await run({
      idleEviction: availableSnapshot([snapshotRow("w", { idleSinceMs: 1_000, dueAtMs: 61_000 })]),
      leaseRegistry: fakeLeaseRegistry(),
      nowMs: NOW_MS,
      targets: null,
      stop: recordingStop([]),
    });
    const row = rowFor(result, "w");
    expect(row).toBeDefined();
    expect(row!).toEqual({
      workload: "w",
      action: "would-evict",
      idleSinceMs: 1_000,
      dueAtMs: 61_000,
    });
  });

  test("G4: dueAtMs equal to nowMs is omitted while one ms ahead is carried", async () => {
    const run = requireRun();
    const reached = {
      idleEviction: availableSnapshot([snapshotRow("w", { due: false, dueAtMs: NOW_MS })]),
      leaseRegistry: fakeLeaseRegistry(),
      nowMs: NOW_MS,
    };
    const dryRow = rowFor(await run({ ...reached, targets: null, stop: recordingStop([]) }), "w");
    expect(dryRow).toBeDefined();
    expect(dryRow!).toEqual({ workload: "w", action: "skipped", reason: "NotDue" });
    expect("dueAtMs" in dryRow!).toBe(false);

    const stops: [string, IdleEvictKind][] = [];
    const wetRow = rowFor(
      await run({
        ...reached,
        targets: [{ workload: "w", kind: "modelrun" }],
        stop: recordingStop(stops),
      }),
      "w",
    );
    expect(wetRow).toBeDefined();
    expect(wetRow!).toEqual({ workload: "w", action: "skipped", reason: "NotDue" });
    expect("dueAtMs" in wetRow!).toBe(false);
    expect(stops).toEqual([]);

    const aheadRow = rowFor(
      await run({
        idleEviction: availableSnapshot([snapshotRow("w", { due: false, dueAtMs: NOW_MS + 1 })]),
        leaseRegistry: fakeLeaseRegistry(),
        nowMs: NOW_MS,
        targets: null,
        stop: recordingStop([]),
      }),
      "w",
    );
    expect(aheadRow).toBeDefined();
    expect(aheadRow!).toEqual({
      workload: "w",
      action: "skipped",
      reason: "NotDue",
      dueAtMs: NOW_MS + 1,
    });
  });
});
