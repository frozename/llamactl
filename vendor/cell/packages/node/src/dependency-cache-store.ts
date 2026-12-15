import type {
  CacheTuple,
  DependencyCachePublication,
  DependencyCacheStore,
  DependencyPreparePin,
} from "@cell/executor";
import type { Database } from "bun:sqlite";

import {
  DependencyRetentionStore,
  tupleParams,
  writeDependencyView,
} from "./dependency-retention-store.js";
import { immediate } from "./lease-transactions.js";

type TupleParams = [string, string, string];

export class SqliteDependencyCacheStore implements DependencyCacheStore {
  readonly retention: DependencyRetentionStore;
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    this.retention = new DependencyRetentionStore(db);
  }

  pin(tuple: CacheTuple, leaseId: string): DependencyPreparePin | false | undefined {
    return this.retention.pin(tuple, leaseId);
  }

  quarantinedUntil(tuple: CacheTuple, nowS: number): number | undefined {
    const params = tupleParams(tuple);
    const row = this.db
      .query<{ untilS: number }, TupleParams>(
        "SELECT untilS FROM dependency_quarantine WHERE client = ? AND namespace = ? AND cacheKey = ?",
      )
      .get(...params);
    if (row === null) return undefined;
    if (row.untilS > nowS) return row.untilS;
    immediate(this.db, () => {
      this.db.run(
        "DELETE FROM dependency_quarantine WHERE client = ? AND namespace = ? AND cacheKey = ? AND untilS <= ?",
        [...params, nowS],
      );
    });
    return undefined;
  }

  quarantine(tuple: CacheTuple, untilS: number, reason: string): void {
    immediate(this.db, () => {
      this.db.run(
        `INSERT INTO dependency_quarantine (client, namespace, cacheKey, untilS, reason)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (client, namespace, cacheKey)
         DO UPDATE SET untilS = excluded.untilS, reason = excluded.reason`,
        [...tupleParams(tuple), untilS, reason],
      );
    });
  }

  entry(tuple: CacheTuple): { manifestSha256: string } | undefined {
    return (
      this.db
        .query<{ manifestSha256: string }, TupleParams>(
          "SELECT manifestSha256 FROM dependency_entries WHERE client = ? AND namespace = ? AND cacheKey = ?",
        )
        .get(...tupleParams(tuple)) ?? undefined
    );
  }

  recordEntry(
    tuple: CacheTuple,
    { manifestSha256, bytes, inodes }: { manifestSha256: string; bytes: number; inodes: number },
    nowS: number,
    publication?: DependencyCachePublication,
  ): void {
    immediate(this.db, () => {
      this.retention.assertWritable(tuple);
      this.db.run(
        `INSERT INTO dependency_entries
           (client, namespace, cacheKey, manifestSha256, bytes, inodes, createdAtS, lastUsedAtS)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (client, namespace, cacheKey) DO UPDATE SET
           manifestSha256 = excluded.manifestSha256, bytes = excluded.bytes,
           inodes = excluded.inodes, lastUsedAtS = excluded.lastUsedAtS`,
        [...tupleParams(tuple), manifestSha256, bytes, inodes, nowS, nowS],
      );
      this.retention.recordPublication(tuple, publication);
    });
  }

  touch(tuple: CacheTuple, nowS: number): void {
    immediate(this.db, () => {
      this.db.run(
        "UPDATE dependency_entries SET lastUsedAtS = ? WHERE client = ? AND namespace = ? AND cacheKey = ?",
        [nowS, ...tupleParams(tuple)],
      );
    });
  }

  removeEntry(tuple: CacheTuple): void {
    immediate(this.db, () => {
      this.retention.assertWritable(tuple);
      this.db.run(
        "DELETE FROM dependency_entries WHERE client = ? AND namespace = ? AND cacheKey = ?",
        tupleParams(tuple),
      );
    });
  }

  setView(leaseId: string, view: (CacheTuple & { members: readonly string[] }) | null): void {
    immediate(this.db, () => {
      if (view === null) {
        this.db.run("DELETE FROM dependency_views WHERE leaseId = ?", [leaseId]);
        this.retention.clearLeasePins(leaseId);
        return;
      }
      this.retention.assertWritable(view);
      writeDependencyView(this.db, leaseId, view);
    });
  }
}
