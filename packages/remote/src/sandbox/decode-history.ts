import type { Database } from "bun:sqlite";

import type { GuardHistoryRecorder, GuardHistoryTick } from "./decode-guard.js";

export function createGuardHistory(
  db: Database,
  maxRows: number,
): GuardHistoryRecorder & {
  query(
    startMs: number,
    endMs: number,
    limit: number,
  ): {
    ticks: GuardHistoryTick[];
    truncated: boolean;
    retainedLoss: number;
    recordedLoss: number;
    complete: false;
    eligibleForD39: false;
  };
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
    query(
      startMs,
      endMs,
      limit,
    ): {
      ticks: GuardHistoryTick[];
      truncated: boolean;
      retainedLoss: number;
      recordedLoss: number;
      complete: false;
      eligibleForD39: false;
    } {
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
      return {
        ticks: rows.slice(0, limit).map((row) => JSON.parse(row.evidence) as GuardHistoryTick),
        truncated: rows.length > limit,
        retainedLoss: meta.removed,
        recordedLoss: meta.lost,
        complete: false,
        eligibleForD39: false,
      };
    },
  };
}
