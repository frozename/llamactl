import {
  isKindPreemptibility,
  type ManifestEntry,
  type NodeSandboxRefusal,
  type SandboxExecClaimsV1,
} from "@cell/contract";
import { type IsolationBackend, SyncLeaseInvalid } from "@cell/executor";
import { Database } from "bun:sqlite";

import { SqliteDependencyCacheStore } from "./dependency-cache-store.js";
import { LeaseActivityStore } from "./lease-activity.js";
import { FIND_VISIBLE_EVENT, INSERT_LEASE_EVENT } from "./lease-events-sql.js";
import {
  type ExpiryReason,
  isFiniteMemory,
  isInteger,
  isPositiveInteger,
  isText,
  type LeaseEvent,
  migrate,
  parseEvent,
  parseLease,
  type StoredGrantSnapshot,
  type StoredLease,
} from "./lease-schema.js";
import { immediate, retryBusy } from "./lease-transactions.js";
import { WorkspaceGcStore } from "./workspace-gc-store.js";
import { parseWorkspace, type WorkspaceRecord, type WorkspaceState } from "./workspace-state.js";

export type AcquireLeaseInput = Pick<
  StoredLease,
  | "id"
  | "client"
  | "kind"
  | "class"
  | "pool"
  | "slot"
  | "memGiB"
  | "cpuPct"
  | "maxTtlS"
  | "idleTtlS"
  | "admission"
> &
  Omit<StoredGrantSnapshot, "execVerbs"> & { ttlS: number };

export type PoolLimits = { slots: number; memGiB: number; cpuQuotaPct: number };

type Transitions = { transitions: LeaseEvent[] };
type Changed = { changed: boolean } & Transitions;
type StoppedUnit = { id: string; cleaned: boolean; retire?: string };
type LeaseResults = { leases: StoredLease[] } & Transitions;
type Renewal =
  | { kind: "renewed"; expiresAtS: number }
  | { kind: "expired" }
  | { kind: "unknown" }
  | { kind: "not-owned" };

type Preemption = {
  outcome: "preempted" | "ineligible" | "unknown";
  state: StoredLease["state"] | "unknown";
};

export type PoolRefusal = "PoolMemoryExhausted" | "CpuQuotaExhausted" | "ConcurrencyCap";

type Acquisition =
  | { granted: true; lease: StoredLease }
  | { granted: false; reason: PoolRefusal | "deadline" | null };

const OCCUPANCY = `
  WITH occupied AS (
    SELECT slot, memGiB, cpuPct FROM leases
    WHERE pool = $pool AND (state = 'active' OR cleanupPending = 1)
  )`;

const MEMORY_FITS = "(COALESCE((SELECT SUM(memGiB) FROM occupied), 0) + $memGiB <= $totalMemGiB)";
const CPU_FITS = "(COALESCE((SELECT SUM(cpuPct) FROM occupied), 0) <= $cpuQuotaPct - $cpuPct)";
const SLOT_FITS = `(NOT EXISTS (SELECT 1 FROM occupied WHERE slot = $slot)
    AND NOT EXISTS (SELECT 1 FROM retired WHERE pool = $pool AND slot = $slot)
    AND (SELECT COUNT(*) FROM occupied) < $slots)`;

const ACQUIRE = `${OCCUPANCY}
  INSERT INTO leases (
    id, client, kind, class, pool, slot, memGiB, cpuPct,
    createdAtS, expiresAtS, maxTtlS, idleTtlS, lastActivityS, state,
    flavour, effectivePriority, preemptible, workspaceOwned, tag, workspaceKey, limits
  )
  SELECT $id, $client, $kind, $class, $pool, $slot, $memGiB, $cpuPct,
    $now, $expiry, $maxTtlS, $idleTtlS, $now, 'active',
    $flavour, $effectivePriority, $preemptible, 1, $tag, $workspaceKey, $limits
  WHERE ${MEMORY_FITS} AND ${CPU_FITS} AND ${SLOT_FITS}
  ON CONFLICT (id) DO NOTHING
  RETURNING *`;

const POOL_REFUSAL = `${OCCUPANCY}
  SELECT CASE
    WHEN NOT ${MEMORY_FITS} THEN 'PoolMemoryExhausted'
    WHEN NOT ${CPU_FITS} THEN 'CpuQuotaExhausted'
    WHEN NOT ${SLOT_FITS} THEN 'ConcurrencyCap'
  END AS reason`;

const LIVE = `state = 'active' AND expiresAtS > $now
    AND (busy > 0 OR idleTtlS IS NULL OR lastActivityS > $now - idleTtlS)`;
const LIVE_LEASE = `WHERE id = $id AND ${LIVE}`;
const LIVE_WORKSPACE_LEASE = `FROM leases ${LIVE_LEASE}`;

function positive(value: number, name: string): void {
  if (!isPositiveInteger(value)) {
    throw new Error(`${name} must be a positive safe integer`);
  }
}

function validateGrant(input: AcquireLeaseInput, limits: PoolLimits): void {
  const { memGiB, cpuPct, ttlS, maxTtlS, idleTtlS } = input;
  if (!isFiniteMemory(memGiB) || memGiB === 0)
    throw new Error("memGiB must be positive and finite");
  if (!isFiniteMemory(limits.memGiB)) throw new Error("Pool memGiB must be nonnegative and finite");
  for (const [name, value] of Object.entries({ cpuPct, ttlS, maxTtlS })) {
    positive(value, name);
  }
  if (idleTtlS !== null) {
    positive(idleTtlS, "idleTtlS");
  }
  for (const [name, value] of Object.entries({
    slots: limits.slots,
    cpuQuotaPct: limits.cpuQuotaPct,
  })) {
    if (!isInteger(value) || value < 0) {
      throw new Error(`Pool ${name} must be a nonnegative safe integer`);
    }
  }
}

function optionalLease(row: unknown): StoredLease | null {
  return row === null ? null : parseLease(row);
}

type RecoveryBackend = Pick<IsolationBackend, "createLease" | "hasUnfinishedWorkspacePublish">;
type ResolveBackend = (lease: StoredLease) => RecoveryBackend | undefined;
type PublishProbeFailure =
  "workspace_unrecoverable" | "workspace_publish_pending" | "workspace_marker_check_failed";

async function probeWorkspacePublish(
  lease: StoredLease,
  resolveBackend: ResolveBackend,
): Promise<PublishProbeFailure | null> {
  try {
    const backend = resolveBackend(lease);
    if (
      backend === undefined ||
      (backend.createLease !== undefined && backend.hasUnfinishedWorkspacePublish === undefined)
    ) {
      return "workspace_unrecoverable";
    }
    return (await backend.hasUnfinishedWorkspacePublish?.(lease.id)) === true
      ? "workspace_publish_pending"
      : null;
  } catch {
    return "workspace_marker_check_failed";
  }
}

export class LeaseStore {
  readonly activity: LeaseActivityStore;
  readonly workspaceGc: WorkspaceGcStore;
  readonly dependencyCache: SqliteDependencyCacheStore;
  private readonly db: Database;
  private readonly clock: () => number;
  private workspaceRecovery: "pending" | "running" | "complete" = "pending";

  /** Backend listing is optional until the node reconciler sweep supplies live lease IDs. */
  constructor(path: string, clock: () => number, liveLeaseIds?: () => ReadonlySet<string>) {
    this.clock = clock;
    this.db = new Database(path, { create: true, strict: true });
    this.workspaceGc = new WorkspaceGcStore(this.db, () => this.now());
    this.dependencyCache = new SqliteDependencyCacheStore(this.db);
    this.activity = new LeaseActivityStore(
      this.db,
      this.mutate.bind(this),
      this.lookupLease.bind(this),
      this.loadWorkspace.bind(this),
    );
    try {
      this.db.run("PRAGMA busy_timeout = 100");
      this.db.run("PRAGMA foreign_keys = ON");
      migrate(this.db);
      retryBusy(() => this.db.run("PRAGMA journal_mode = WAL"));
      this.db.run("PRAGMA synchronous = FULL");
      this.restart(liveLeaseIds);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private now(): number {
    const now = this.clock();
    if (!isInteger(now)) {
      throw new Error("Lease clock must return integer epoch seconds");
    }
    return now;
  }

  private restart(lister: (() => ReadonlySet<string>) | undefined): void {
    // A grant made during discovery cannot be judged against that discovery's snapshot.
    const candidates =
      lister === undefined
        ? []
        : this.db.query("SELECT * FROM leases WHERE state = 'active'").all().map(parseLease);
    const live = lister?.();
    const missing = live === undefined ? [] : candidates.filter(({ id }) => !live.has(id));
    immediate(this.db, () => {
      const now = this.now();
      if (live === undefined) {
        this.db.run("UPDATE leases SET busy = 0 WHERE state = 'active' AND busy > 0");
      } else {
        for (const { id } of candidates) {
          this.db.run("UPDATE leases SET busy = 0 WHERE id = ? AND state = 'active'", [id]);
        }
      }
      this.expire(now, null);
      for (const { id } of missing) {
        this.endMissingUnit(id, now);
      }
    });
  }

  private emit(
    lease: StoredLease,
    kind: Exclude<LeaseEvent["kind"], "refuse">,
    now: number,
    reason: string | null = null,
  ): LeaseEvent {
    return parseEvent(
      this.db
        .query(INSERT_LEASE_EVENT)
        .get(
          lease.id,
          lease.client,
          kind,
          reason,
          now,
          kind === "acquire" || kind === "renew" ? lease.expiresAtS : null,
        ),
    );
  }

  recordRefusal(client: string, reason: NodeSandboxRefusal): LeaseEvent {
    return immediate(this.db, () =>
      parseEvent(
        this.db.query(INSERT_LEASE_EVENT).get(null, client, "refuse", reason, this.now(), null),
      ),
    );
  }

  private end(
    id: string,
    client: string | null,
    state: Exclude<StoredLease["state"], "active">,
    now: number,
    reason: ExpiryReason | null = null,
  ): StoredLease | null {
    const lease = optionalLease(
      this.db
        .query(
          `
      UPDATE leases SET state = $state, reason = $reason, cleanupPending = 1, busy = 0, endedAtS = $now
      WHERE id = $id AND state = 'active' AND ($client IS NULL OR client = $client)
      RETURNING *
    `,
        )
        .get({ id, client, state, reason, now }),
    );
    if (lease !== null) this.deleteWorkspace(id);
    return lease;
  }

  private deleteWorkspace(id: string): void {
    // The retained tree belongs to workspace GC.
    this.db.run("DELETE FROM workspaces WHERE leaseId = ?", [id]);
    this.db.run("DELETE FROM dependency_views WHERE leaseId = ?", [id]);
  }

  private endMissingUnit(id: string, now: number): void {
    const lease = this.end(id, null, "expired", now, "unit_missing");
    if (lease !== null) this.emit(lease, "expire", now, lease.reason);
  }

  private expire(now: number, client: string | null): LeaseResults {
    const leases = this.db
      .query(
        `
      UPDATE leases
      SET state = 'expired', reason = CASE WHEN expiresAtS <= $now THEN 'absolute' ELSE 'idle' END,
        cleanupPending = 1, busy = 0, endedAtS = $now
      WHERE state = 'active' AND ($client IS NULL OR client = $client)
        AND (expiresAtS <= $now OR (busy = 0 AND lastActivityS <= $now - idleTtlS))
      RETURNING *
    `,
      )
      .all({ now, client })
      .map(parseLease);
    return {
      leases,
      transitions: leases.map((lease) => {
        this.deleteWorkspace(lease.id);
        return this.emit(lease, "expire", now, lease.reason);
      }),
    };
  }

  private mutate<T extends object>(
    client: string | null,
    operation: (now: number, events: LeaseEvent[]) => T,
  ): T & Transitions {
    return immediate(this.db, () => {
      const now = this.now();
      const { transitions } = this.expire(now, client);
      return { ...operation(now, transitions), transitions };
    });
  }

  /**
   * Commit admission against current pool reservations under the write lock.
   * Grants are class-configured values or TTLs normalized by admission, not raw request data.
   * D15 owns host gates and client quota. A zero pool budget permits no positive grant.
   */
  acquire(
    input: AcquireLeaseInput,
    limits: PoolLimits,
    withinDeadline: () => boolean = () => true,
  ): Acquisition & Transitions {
    validateGrant(input, limits);
    return this.mutate<Acquisition>(null, (now, events) => {
      if (!isInteger(now + input.maxTtlS)) {
        throw new Error("Invalid maximum expiry in epoch seconds");
      }
      const {
        ttlS,
        admission,
        pool,
        slot,
        cpuPct,
        memGiB,
        limits: grantedResources,
        ...grant
      } = input;
      const budget = {
        pool,
        slot,
        cpuPct,
        memGiB,
        slots: limits.slots,
        totalMemGiB: limits.memGiB,
        cpuQuotaPct: limits.cpuQuotaPct,
      };
      // Taking the write lock can consume the rest of the admission window.
      if (!withinDeadline()) return { granted: false, reason: "deadline" };
      const lease = optionalLease(
        this.db.query(ACQUIRE).get({
          ...grant,
          ...budget,
          limits: JSON.stringify(grantedResources),
          now,
          expiry: now + Math.min(ttlS, input.maxTtlS),
          flavour: admission?.flavour ?? null,
          effectivePriority: admission?.effectivePriority ?? null,
          preemptible: admission === undefined ? null : Number(admission.preemptible),
        }),
      );
      if (lease !== null) {
        events.push(this.emit(lease, "acquire", now));
        return { granted: true, lease };
      }
      const refusal = this.db
        .query<{ reason: PoolRefusal | null }, typeof budget>(POOL_REFUSAL)
        .get(budget);
      return { granted: false, reason: refusal?.reason ?? null };
    });
  }

  renew(
    id: string,
    client: string,
    ttlS: number,
    prepare?: (lease: StoredLease, now: number) => SandboxExecClaimsV1["verbs"],
  ): Renewal & Transitions {
    positive(ttlS, "ttlS");
    return this.mutate<Renewal>(client, (now, events) => {
      const lease = optionalLease(this.db.query("SELECT * FROM leases WHERE id = ?").get(id));
      if (lease === null) {
        return { kind: "unknown" };
      }
      if (lease.client !== client) {
        return { kind: "not-owned" };
      }
      if (lease.state !== "active") {
        return { kind: "expired" };
      }
      const cap = lease.createdAtS + lease.maxTtlS;
      const expiresAtS = Math.max(lease.expiresAtS, now + Math.min(ttlS, cap - now));
      // A failed token preparation must not leave an extended lease or a renew event.
      const verbs = prepare?.({ ...lease, expiresAtS }, now);
      this.db.run("UPDATE leases SET expiresAtS = ? WHERE id = ?", [expiresAtS, id]);
      if (verbs !== undefined && lease.grant?.execVerbs === undefined) {
        this.bindExecVerbs(id, verbs, now);
      }
      events.push(this.emit({ ...lease, expiresAtS }, "renew", now));
      return { kind: "renewed", expiresAtS };
    });
  }

  private finishLease(id: string, client: string | null, state: "released" | "preempted"): Changed {
    return this.mutate(client, (now, events) => {
      const lease = this.end(id, client, state, now);
      if (lease !== null) {
        events.push(this.emit(lease, state === "released" ? "release" : "preempt", now));
      }
      return { changed: lease !== null };
    });
  }

  release(id: string, client: string): Changed {
    return this.finishLease(id, client, "released");
  }

  preempt(id: string): Changed {
    return this.finishLease(id, null, "preempted");
  }

  /**
   * Guarded preemption for the in-process control plane: eligibility is rechecked inside the
   * same IMMEDIATE transaction that records the terminal state and its single outbox event.
   * A lease already ended by this mutate's expiry pass reports its terminal state instead.
   */
  preemptEligible(id: string): Preemption & Transitions {
    return this.mutate(null, (now, events): Preemption => {
      const lease = this.lookupLease(id);
      if (lease === null) return { outcome: "unknown", state: "unknown" };
      if (
        lease.state === "active" &&
        lease.admission?.preemptible === true &&
        isKindPreemptibility({ kind: lease.kind, preemptible: true }) &&
        lease.grant?.execVerbs !== undefined
      ) {
        const ended = this.end(id, null, "preempted", now);
        if (ended !== null) {
          events.push(this.emit(ended, "preempt", now));
          return { outcome: "preempted", state: "preempted" };
        }
      }
      return { outcome: "ineligible", state: lease.state };
    });
  }

  /** Call only after the backend proves the unit is gone, not just that cleanup was requested. */
  markCleaned(id: string): Changed {
    return immediate(this.db, () => this.markUnitCleaned(id, this.now()));
  }

  private markUnitCleaned(id: string, now: number): Changed {
    const lease = optionalLease(
      this.db
        .query(
          "UPDATE leases SET cleanupPending = 0 WHERE id = ? AND cleanupPending = 1 RETURNING *",
        )
        .get(id),
    );
    const transitions = lease === null ? [] : [this.emit(lease, "cleaned", now)];
    return { changed: lease !== null, transitions };
  }

  recordStoppedUnits(units: readonly StoppedUnit[]): void {
    if (units.length === 0) return;
    immediate(this.db, () => {
      const now = this.now();
      for (const unit of units) this.recordStoppedUnit(unit, now);
    });
  }

  private recordStoppedUnit({ id, cleaned, retire }: StoppedUnit, now: number): void {
    if (cleaned) {
      this.endMissingUnit(id, now);
    } else {
      // Active rows cannot carry cleanupPending, and an unproven stop is not a missing unit.
      const lease = this.end(id, null, "released", now);
      if (lease !== null) this.emit(lease, "release", now);
    }
    if (retire !== undefined) {
      const lease = this.lookupLease(id);
      if (lease !== null) this.recordRetirement(lease.pool, lease.slot, retire, now);
    }
    if (cleaned) this.markUnitCleaned(id, now);
  }

  retireSlot(pool: string, slot: string, reason: string): Changed {
    for (const [name, value] of Object.entries({ pool, slot, reason })) {
      if (!isText(value)) {
        throw new Error(`Invalid retirement ${name}`);
      }
    }
    return immediate(this.db, () => this.recordRetirement(pool, slot, reason, this.now()));
  }

  private recordRetirement(pool: string, slot: string, reason: string, now: number): Changed {
    const { changes } = this.db
      .query(
        "INSERT INTO retired (pool, slot, reason, atS) VALUES (?, ?, ?, ?) ON CONFLICT (pool, slot) DO NOTHING",
      )
      .run(pool, slot, reason, now);
    const transitions: LeaseEvent[] = [];
    if (changes === 1) {
      const lease = optionalLease(
        this.db
          .query(
            `
          SELECT * FROM leases WHERE pool = ? AND slot = ? AND (state = 'active' OR cleanupPending = 1)
        `,
          )
          .get(pool, slot),
      );
      if (lease !== null) {
        transitions.push(this.emit(lease, "retire", now, reason));
      }
    }
    return { changed: changes === 1, transitions };
  }

  expireDue(): LeaseResults {
    return immediate(this.db, () => this.expire(this.now(), null));
  }

  sweepDue(unconfirmedGraceS: number): Transitions {
    return this.mutate(null, (now, events) => {
      const candidates = this.db
        .query<{ id: string }, [number]>(
          `SELECT id FROM leases WHERE state = 'active' AND execVerbs IS NULL
          AND limits IS NOT NULL AND createdAtS <= ?`,
        )
        .all(now - unconfirmedGraceS);
      for (const { id } of candidates) {
        const lease = this.end(id, null, "released", now);
        if (lease !== null) events.push(this.emit(lease, "release", now));
      }
      return {};
    });
  }

  activePoolUsage(pool: string): { slots: number; memGiB: number; cpuPct: number } {
    return (
      this.db
        .query<{ slots: number; memGiB: number; cpuPct: number }, { pool: string; now: number }>(
          `SELECT COUNT(*) AS slots, TOTAL(memGiB) AS memGiB, COALESCE(SUM(cpuPct), 0) AS cpuPct
       FROM leases WHERE pool = $pool AND ${LIVE}`,
        )
        .all({ pool, now: this.now() })[0] ?? { slots: 0, memGiB: 0, cpuPct: 0 }
    );
  }

  activeLeaseCount(client: string): number {
    return (
      this.db
        .query<{ count: number }, { client: string; now: number }>(
          `SELECT COUNT(*) AS count FROM leases WHERE client = $client AND ${LIVE}`,
        )
        .get({ client, now: this.now() })?.count ?? 0
    );
  }

  list(client: string): LeaseResults {
    return this.mutate(client, () => ({
      leases: this.db
        .query("SELECT * FROM leases WHERE client = ? ORDER BY id")
        .all(client)
        .map(parseLease),
    }));
  }

  lookupLease(id: string): StoredLease | null {
    return optionalLease(this.db.query("SELECT * FROM leases WHERE id = ?").get(id));
  }

  unconfirmedUnitIds(): string[] {
    return this.db
      .query<{ id: string }, []>(
        "SELECT id FROM leases WHERE state = 'active' OR cleanupPending = 1",
      )
      .all()
      .map(({ id }) => id);
  }

  pendingCleanup(): StoredLease[] {
    return this.db.query("SELECT * FROM leases WHERE cleanupPending = 1").all().map(parseLease);
  }

  bindExecVerbs(id: string, verbs: SandboxExecClaimsV1["verbs"], now = this.now()): void {
    const bound = this.db
      .query<never, { now: number; id: string; verbs: string }>(
        `UPDATE leases SET execVerbs = $verbs ${LIVE_LEASE}
         AND limits IS NOT NULL AND execVerbs IS NULL`,
      )
      .run({ now, id, verbs: JSON.stringify(verbs) });
    if (bound.changes !== 1) throw new Error("Cannot bind an exec grant to this lease");
  }

  eventTail(): number {
    const row = this.db
      .query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'events'")
      .get();
    return row?.seq ?? 0;
  }

  resolveCursor(client: string, cursor: string): number | undefined {
    const event = this.db.query(FIND_VISIBLE_EVENT).get(cursor, client);
    return event === null ? undefined : parseEvent(event).id;
  }

  /** Internal outbox paging includes bookkeeping events and must not be exposed as-is. */
  readEvents(client: string, afterId: number, limit: number): LeaseEvent[] {
    if (!isInteger(afterId) || afterId < 0) {
      throw new Error("Invalid lease event cursor");
    }
    positive(limit, "limit");
    return this.db
      .query("SELECT * FROM events WHERE client = ? AND id > ? ORDER BY id LIMIT ?")
      .all(client, afterId, limit)
      .map(parseEvent);
  }

  beginActivity(id: string, client: string): Changed {
    return this.mutate(client, () => ({
      changed:
        this.db.run(
          `
        UPDATE leases SET busy = busy + 1 WHERE id = ? AND client = ? AND state = 'active'
      `,
          [id, client],
        ).changes === 1,
    }));
  }

  finishActivity(id: string, client: string, success: boolean): Changed {
    const { changed, transitions } = this.activity.release(id, client, success, false);
    return { changed, transitions };
  }

  /**
   * The persisted row is authoritative for live readiness when read by begin under
   * lease-transition exclusion after authenticating and checking the lease is live.
   * WorkspaceSync's in-memory flag is a cache that may only be stricter.
   */
  loadWorkspace(id: string): WorkspaceState {
    if (this.workspaceRecovery === "complete") {
      const workspace = this.readWorkspace(id);
      if (workspace.ready) return workspace;
    }
    return { manifest: [], ready: false };
  }

  private readWorkspace(id: string): WorkspaceRecord {
    return parseWorkspace(
      this.db.query("SELECT manifest, ready, generation FROM workspaces WHERE leaseId = ?").get(id),
    );
  }

  markWorkspaceUnready(id: string): number {
    if (this.workspaceRecovery !== "complete") throw new SyncLeaseInvalid();
    const { marked, generation } = immediate(this.db, () => {
      const previous = this.db
        .query<{ generation: number }, [string]>(
          "SELECT generation FROM workspaces WHERE leaseId = ?",
        )
        .get(id);
      const generation = (previous?.generation ?? 0) + 1;
      positive(generation, "Workspace generation");
      const marked = this.db
        .query(
          `INSERT INTO workspaces (leaseId, manifest, ready, generation)
          SELECT id, '[]', 0, $generation ${LIVE_WORKSPACE_LEASE}
          ON CONFLICT (leaseId) DO UPDATE SET ready = 0, generation = excluded.generation`,
        )
        .run({ id, now: this.now(), generation });
      return { marked, generation };
    });
    if (marked.changes !== 1) throw new SyncLeaseInvalid();
    return generation;
  }

  commitWorkspace(
    id: string,
    manifest: readonly ManifestEntry[],
    signal: AbortSignal,
    fence?: number,
  ): boolean {
    if (this.workspaceRecovery !== "complete" || !isPositiveInteger(fence)) return false;
    const snapshot = JSON.stringify(manifest);
    return immediate(this.db, () => {
      const now = this.now();
      if (signal.aborted) return false;
      return (
        this.db
          .query(
            `UPDATE workspaces SET manifest = $snapshot, ready = 1
          WHERE leaseId = $id AND ready = 0 AND generation = $fence
            AND EXISTS (SELECT 1 ${LIVE_WORKSPACE_LEASE})`,
          )
          .run({ id, now, snapshot, fence }).changes === 1
      );
    });
  }

  /**
   * Run after restart reconciliation and before serving workspace operations. A pending
   * publish or other unprovable state ends the lease. Production v1 is check/build
   * only: a missing row also ends terminal, scratch and git-in leases that never sync.
   * Revisit the missing-row policy when git-in or ready-at-grant lands.
   */
  async recoverWorkspaces(
    resolveBackend: ResolveBackend,
  ): Promise<ReadonlyMap<string, WorkspaceState>> {
    if (this.workspaceRecovery === "running") throw new Error("Workspace recovery already running");
    this.workspaceRecovery = "running";
    try {
      const restored = this.restoreWorkspaces(await this.probeWorkspaces(resolveBackend));
      this.workspaceRecovery = "complete";
      return restored;
    } catch (error) {
      this.workspaceRecovery = "pending";
      throw error;
    }
  }

  private async probeWorkspaces(
    resolveBackend: ResolveBackend,
  ): Promise<Map<string, PublishProbeFailure | null>> {
    const candidates = this.db
      .query("SELECT * FROM leases WHERE state = 'active'")
      .all()
      .map(parseLease);
    const checked = new Map<string, PublishProbeFailure | null>();
    for (const lease of candidates) {
      checked.set(lease.id, await probeWorkspacePublish(lease, resolveBackend));
    }
    return checked;
  }

  private restoreWorkspaces(
    checked: ReadonlyMap<string, PublishProbeFailure | null>,
  ): ReadonlyMap<string, WorkspaceState> {
    return this.mutate(null, (now, events) => {
      const restored = new Map<string, WorkspaceState>();
      const active = this.db.query("SELECT id FROM leases WHERE id = ? AND state = 'active'");
      for (const [id, failure] of checked) {
        if (active.get(id) === null) continue;
        const workspace =
          failure === null ? this.readWorkspace(id) : { ready: false as const, reason: failure };
        if (workspace.ready) {
          restored.set(id, workspace);
        } else {
          const lease = this.end(id, null, "expired", now, workspace.reason);
          if (lease !== null) {
            events.push(this.emit(lease, "expire", now, lease.reason));
          }
        }
      }
      return { restored };
    }).restored;
  }

  close(): void {
    this.db.close();
  }

  synchronousModeForTest(): unknown {
    return this.db.query("PRAGMA synchronous").get();
  }
}
