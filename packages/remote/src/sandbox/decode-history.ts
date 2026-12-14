import type { Database } from "bun:sqlite";

import { dirname, join } from "node:path";

import type {
  DecodeGuard,
  GuardHistoryRecorder,
  GuardHistoryTick,
  SandboxGuardHandle,
} from "./decode-guard.js";

// Retain seven days of five-second ticks.
export const GUARD_HISTORY_MAX_ROWS = 120_960;

type HistoryQuery = {
  ticks: GuardHistoryTick[];
  truncated: boolean;
  retainedLoss: number;
  recordedLoss: number;
  attributedSamples: number;
  unattributedSamples: number;
  attributedByLease: Record<string, number>;
  complete: false;
  eligibleForD39: false;
};

type LeaseEligibility = {
  leaseId: string;
  attributedSamples: number;
  unattributedSamples: number;
  status: "insufficient-attributed-samples" | "attributed-samples-present";
  complete: false;
  eligibleForD39: false;
};

type AttributionGroup = { lease: string | null; n: number };

export function guardHistoryPath(leaseDatabasePath: string): string {
  return join(dirname(leaseDatabasePath), "guard-history.sqlite");
}

function attributionGroups(db: Database, startMs: number, endMs: number): AttributionGroup[] {
  return db
    .query(
      "SELECT json_extract(evidence,'$.attribution.leaseId') AS lease, SUM(json_array_length(evidence,'$.samples')) AS n FROM guard_history WHERE observed_at >= ? AND observed_at < ? GROUP BY lease",
    )
    .all(startMs, endMs) as AttributionGroup[];
}

function queryHistory(
  db: Database,
  maxRows: number,
  startMs: number,
  endMs: number,
  limit: number,
): HistoryQuery {
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    startMs > endMs ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > maxRows
  )
    throw new RangeError("invalid history window or limit");
  const rows = db
    .query(
      "SELECT evidence FROM guard_history WHERE observed_at >= ? AND observed_at < ? ORDER BY observed_at, id LIMIT ?",
    )
    .all(startMs, endMs, limit + 1) as { evidence: string }[];
  const meta = db.query("SELECT removed, lost FROM guard_history_meta WHERE id = 1").get() as {
    removed: number;
    lost: number;
  };
  let attributedSamples = 0;
  let unattributedSamples = 0;
  const attributedByLease: Record<string, number> = {};
  for (const group of attributionGroups(db, startMs, endMs)) {
    if (group.lease === null) {
      unattributedSamples += group.n;
    } else {
      attributedSamples += group.n;
      attributedByLease[group.lease] = (attributedByLease[group.lease] ?? 0) + group.n;
    }
  }
  return {
    ticks: rows.slice(0, limit).map((row) => JSON.parse(row.evidence) as GuardHistoryTick),
    truncated: rows.length > limit,
    retainedLoss: meta.removed,
    recordedLoss: meta.lost,
    attributedSamples,
    unattributedSamples,
    attributedByLease,
    complete: false,
    eligibleForD39: false,
  };
}

function readEligibility(
  db: Database,
  leaseId: string,
  startMs: number,
  endMs: number,
  minAttributedSamples: number,
): LeaseEligibility {
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    startMs > endMs ||
    !Number.isSafeInteger(minAttributedSamples) ||
    minAttributedSamples < 1
  )
    throw new RangeError("invalid history window or minimum");
  let attributedSamples = 0;
  let unattributedSamples = 0;
  for (const group of attributionGroups(db, startMs, endMs)) {
    if (group.lease === null) unattributedSamples += group.n;
    else if (group.lease === leaseId) attributedSamples += group.n;
  }
  return {
    leaseId,
    attributedSamples,
    unattributedSamples,
    status:
      attributedSamples < minAttributedSamples
        ? "insufficient-attributed-samples"
        : "attributed-samples-present",
    complete: false,
    eligibleForD39: false,
  };
}

export function createGuardHistory(
  db: Database,
  maxRows: number,
): GuardHistoryRecorder & {
  query(startMs: number, endMs: number, limit: number): HistoryQuery;
  leaseEligibility(
    leaseId: string,
    startMs: number,
    endMs: number,
    minAttributedSamples: number,
  ): LeaseEligibility;
} {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1)
    throw new RangeError("invalid retention bound");
  db.run(`CREATE TABLE IF NOT EXISTS guard_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, observed_at REAL NOT NULL, evidence TEXT NOT NULL
  );`);
  db.run(
    `CREATE TABLE IF NOT EXISTS guard_history_meta (id INTEGER PRIMARY KEY CHECK (id = 1), removed INTEGER NOT NULL, lost INTEGER NOT NULL);`,
  );
  db.run("INSERT OR IGNORE INTO guard_history_meta VALUES (1, 0, 0)");
  const insert = db.query("INSERT INTO guard_history (observed_at, evidence) VALUES (?, ?)");
  const trim = db.query(
    "DELETE FROM guard_history WHERE id IN (SELECT id FROM guard_history ORDER BY id DESC LIMIT -1 OFFSET ?)",
  );
  const updateLoss = db.query("UPDATE guard_history_meta SET removed = removed + ? WHERE id = 1");
  const enforceRetention = (): void => {
    const result = trim.run(maxRows);
    updateLoss.run(result.changes);
  };
  db.transaction(enforceRetention)();
  const write = db.transaction((tick: GuardHistoryTick) => {
    db.query("UPDATE guard_history_meta SET lost = lost + ? WHERE id = 1").run(tick.lostBefore);
    insert.run(tick.observedAtMs, JSON.stringify(tick));
    enforceRetention();
  });
  return {
    record(tick): void {
      write(tick);
    },
    query: (startMs, endMs, limit) => queryHistory(db, maxRows, startMs, endMs, limit),
    leaseEligibility: (leaseId, startMs, endMs, minAttributedSamples) =>
      readEligibility(db, leaseId, startMs, endMs, minAttributedSamples),
  };
}

export type GuardHistoryReader = Pick<
  ReturnType<typeof createGuardHistory>,
  "query" | "leaseEligibility"
>;

export function withGuardHistory(guard: DecodeGuard, db: Database): SandboxGuardHandle {
  return {
    start(ports): void {
      guard.start(ports);
    },
    async stop(): Promise<void> {
      try {
        await guard.stop();
      } finally {
        try {
          db.close();
        } catch {
          // History shutdown remains best effort.
        }
      }
    },
  };
}
