import type { WorkspaceTreeUsage } from "@cell/executor";
import type { Database } from "bun:sqlite";

import { isCount } from "./admission-gates.js";
import { INSERT_REAP_EVENT } from "./lease-events-sql.js";
import {
  isInteger,
  type LeaseEvent,
  parseEvent,
  parseLease,
  type StoredLease,
} from "./lease-schema.js";
import { immediate } from "./lease-transactions.js";

export type GcScope = { readonly client: string | null; readonly retainS: number };
type Position = { readonly endedAtS: number; readonly id: string };
type Receipt =
  | { readonly state: "claimed" }
  | { readonly state: "removing"; readonly usage: WorkspaceTreeUsage };
export type GcCandidate = Position & { readonly lease: StoredLease; readonly receipt: Receipt };
type Claim = GcCandidate | "legacy-units-unproven" | undefined;

// A live or incompletely cleaned legacy unit could still mount any direct child. Until
// those units are gone, no post-migration lease ID proves exclusive ownership either.
const LEGACY_BLOCKER = `EXISTS (
  SELECT 1 FROM leases AS legacy WHERE legacy.workspaceOwned = 0
    AND (legacy.state = 'active' OR legacy.cleanupPending = 1)
)`;
const ELIGIBLE = `
  l.workspaceOwned = 1 AND l.state IN ('released', 'expired', 'preempted')
  AND l.cleanupPending = 0 AND l.endedAtS <= $now - $retainS
  AND ($client IS NULL OR l.client = $client)
  AND (l.state <> 'preempted' OR l.expiresAtS <= $now)
  AND NOT ${LEGACY_BLOCKER}`;

type RawReceipt = { state: unknown; bytes: unknown; inodes: unknown };

function decodeUsage({ bytes, inodes }: Omit<RawReceipt, "state">): WorkspaceTreeUsage {
  if (!isInteger(bytes) || !isCount(bytes) || !isInteger(inodes) || !isCount(inodes))
    throw new Error("Invalid workspace GC measurement");
  return { bytes, inodes };
}

export class WorkspaceGcStore {
  private readonly db: Database;
  private readonly clock: () => number;

  constructor(db: Database, clock: () => number) {
    this.db = db;
    this.clock = clock;
  }

  setOwned(id: string, owned: boolean): void {
    this.db.run("UPDATE leases SET workspaceOwned = ? WHERE id = ?", [owned ? 1 : 0, id]);
  }

  claimRetained(scope: GcScope, after: Position | undefined): Claim {
    return immediate(this.db, () => {
      const now = this.clock();
      const row = this.db
        .query<Record<string, unknown>, Record<string, string | number | null>>(
          `
        SELECT l.* FROM leases AS l LEFT JOIN workspace_gc AS g ON g.leaseId = l.id
        WHERE ${ELIGIBLE} AND (g.state IS NULL OR g.state IN ('claimed','removing'))
          AND (l.endedAtS, l.id) > ($end, $after)
        ORDER BY l.endedAtS, l.id LIMIT 1
      `,
        )
        .get({
          ...scope,
          now,
          end: after?.endedAtS ?? Number.MIN_SAFE_INTEGER,
          after: after?.id ?? "",
        });
      if (row === null) {
        return this.db.query(`SELECT 1 WHERE ${LEGACY_BLOCKER}`).get() === null
          ? undefined
          : "legacy-units-unproven";
      }
      const lease = parseLease(row);
      const endedAtS = row["endedAtS"];
      if (!isInteger(endedAtS)) throw new Error("Invalid workspace GC retention timestamp");

      // The eligibility check and claim share acquire's write lock. Lease IDs are never
      // reused, and no new mount can borrow this ID once the lease has ended.
      this.db.run(
        `
        INSERT INTO workspace_gc (leaseId, state, atS) VALUES (?, 'claimed', ?)
        ON CONFLICT (leaseId) DO NOTHING
      `,
        [lease.id, now],
      );
      const receipt = this.current(lease.id, scope, now);
      if (receipt === undefined) throw new Error("Missing workspace GC claim");
      return { id: lease.id, endedAtS, lease, receipt };
    });
  }

  private current(id: string, scope: GcScope, now: number): Receipt | undefined {
    const row = this.db
      .query<RawReceipt, Record<string, string | number | null>>(
        `
      SELECT g.state, g.bytes, g.inodes FROM workspace_gc AS g
        JOIN leases AS l ON l.id = g.leaseId
      WHERE l.id = $id AND ${ELIGIBLE} AND g.state IN ('claimed', 'removing')
    `,
      )
      .get({ id, ...scope, now });
    if (row === null) return undefined;
    return row.state === "claimed"
      ? { state: "claimed" }
      : { state: "removing", usage: decodeUsage(row) };
  }

  /** Recheck before deletion and make the measurement durable before calling the backend. */
  prepareRemoval(
    id: string,
    scope: GcScope,
    measurement?: {
      readonly usage: WorkspaceTreeUsage | undefined;
    },
  ): WorkspaceTreeUsage | undefined {
    return immediate(this.db, () => {
      const now = this.clock();
      const receipt = this.current(id, scope, now);
      if (receipt?.state === "removing") return receipt.usage;
      if (receipt === undefined || measurement === undefined) return undefined;
      const { usage } = measurement;
      if (usage === undefined) {
        this.db.run("UPDATE workspace_gc SET state = 'absent', atS = ? WHERE leaseId = ?", [
          now,
          id,
        ]);
        return undefined;
      }
      if (!isCount(usage.bytes) || !isCount(usage.inodes)) return undefined;
      this.db.run(
        `
        UPDATE workspace_gc SET state = 'removing', bytes = ?, inodes = ?, atS = ? WHERE leaseId = ?
      `,
        [usage.bytes, usage.inodes, now, id],
      );
      return usage;
    });
  }

  finishRemoval(id: string): { usage: WorkspaceTreeUsage; event: LeaseEvent } | undefined {
    return immediate(this.db, () => {
      const now = this.clock();
      const row = this.db
        .query<Omit<RawReceipt, "state">, [number, string]>(
          `
        UPDATE workspace_gc SET state = 'reaped', atS = ?
        WHERE leaseId = ? AND state = 'removing'
        RETURNING bytes, inodes
      `,
        )
        .get(now, id);
      if (row === null) return undefined;
      const usage = decodeUsage(row);
      const event = parseEvent(this.db.query(INSERT_REAP_EVENT).get(now, id));
      return { usage, event };
    });
  }
}
