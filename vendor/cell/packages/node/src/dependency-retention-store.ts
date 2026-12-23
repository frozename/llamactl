import type { CacheTuple, DependencyCachePublication, DependencyPreparePin } from "@cell/executor";
import type { Database } from "bun:sqlite";

import { randomUUID } from "node:crypto";

import { immediate } from "./lease-transactions.js";

export type DependencyCollectionClaim = CacheTuple &
  DependencyCachePublication & {
    readonly claimId: string;
    readonly manifestSha256: string;
  };

export function tupleParams({ client, namespace, cacheKey }: CacheTuple): [string, string, string] {
  return [client, namespace, cacheKey];
}

const eligible = `
  FROM dependency_retained_entries r
  JOIN dependency_entries e USING (client, namespace, cacheKey)
  WHERE r.owner = ? AND MAX(e.createdAtS, e.lastUsedAtS) <= ?
    AND NOT EXISTS (
      SELECT 1 FROM dependency_pins p WHERE (p.namespace, p.cacheKey) = (r.namespace, r.cacheKey)
    )
    AND NOT EXISTS (
      SELECT 1 FROM dependency_views v WHERE (v.namespace, v.cacheKey) = (r.namespace, r.cacheKey)
    )
    AND NOT EXISTS (
      SELECT 1 FROM dependency_entries a
      WHERE (a.namespace, a.cacheKey) = (r.namespace, r.cacheKey) AND a.client <> r.client
    )
`;

type Candidate = Omit<DependencyCollectionClaim, "claimId"> & { claimId: string | null };

export class DependencyRetentionStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  collectionLockPath(): string {
    // SQLite resolves database aliases before reporting the file behind the connection.
    const main = this.db
      .query<{ name: string; file: string }, []>("PRAGMA database_list")
      .all()
      .find(({ name }) => name === "main");
    if (main === undefined || main.file === "")
      throw new Error("Dependency retention requires a durable database");
    return main.file + ".dependency-collection";
  }

  enable(): void {
    immediate(this.db, () => {
      this.db.run(`
        CREATE TABLE IF NOT EXISTS dependency_pins (
          id TEXT PRIMARY KEY,
          leaseId TEXT NOT NULL,
          client TEXT NOT NULL,
          namespace TEXT NOT NULL CHECK (length(namespace) = 64),
          cacheKey TEXT NOT NULL CHECK (length(cacheKey) = 64)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dependency_pins_address ON dependency_pins (namespace, cacheKey);
        CREATE INDEX IF NOT EXISTS dependency_pins_lease ON dependency_pins (leaseId);

        CREATE TABLE IF NOT EXISTS dependency_retained_entries (
          client TEXT NOT NULL,
          namespace TEXT NOT NULL,
          cacheKey TEXT NOT NULL,
          owner TEXT NOT NULL CHECK (length(owner) > 0),
          generation TEXT NOT NULL CHECK (length(generation) > 0),
          claimId TEXT UNIQUE,
          PRIMARY KEY (client, namespace, cacheKey),
          FOREIGN KEY (client, namespace, cacheKey)
            REFERENCES dependency_entries (client, namespace, cacheKey) ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dependency_retained_address
          ON dependency_retained_entries (namespace, cacheKey);
        CREATE INDEX IF NOT EXISTS dependency_entries_address
          ON dependency_entries (namespace, cacheKey);
        CREATE INDEX IF NOT EXISTS dependency_views_address
          ON dependency_views (namespace, cacheKey);
      `);
    });
  }

  private enabled(): boolean {
    return (
      this.db.query("SELECT 1 FROM sqlite_schema WHERE name = 'dependency_pins'").get() !== null
    );
  }

  private claimed({ namespace, cacheKey }: CacheTuple): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM dependency_retained_entries
           WHERE namespace = ? AND cacheKey = ? AND claimId IS NOT NULL`,
        )
        .get(namespace, cacheKey) !== null
    );
  }

  pin(tuple: CacheTuple, leaseId: string): DependencyPreparePin | false | undefined {
    if (!this.enabled()) return undefined;
    const id = randomUUID();
    const inserted = immediate(this.db, () => {
      if (this.claimed(tuple)) return false;
      return (
        this.db.run(
          `INSERT INTO dependency_pins (id, leaseId, namespace, cacheKey, client)
           SELECT ?, id, ?, ?, client FROM leases WHERE id = ? AND client = ? AND state = 'active'`,
          [id, tuple.namespace, tuple.cacheKey, leaseId, tuple.client],
        ).changes === 1
      );
    });
    if (!inserted) return false;
    return {
      publishView: (members): void => {
        this.publishView(id, leaseId, tuple, members);
      },
      release: (): void => {
        immediate(this.db, () => this.db.run("DELETE FROM dependency_pins WHERE id = ?", [id]));
      },
    };
  }

  private publishView(
    id: string,
    leaseId: string,
    tuple: CacheTuple,
    members: readonly string[],
  ): void {
    immediate(this.db, () => {
      const { changes } = writeDependencyView(this.db, leaseId, { ...tuple, members });
      // A terminal lease can still have a running unit until its cleanup completes.
      if (changes === 1)
        this.db.run("DELETE FROM dependency_pins WHERE leaseId = ? AND id <> ?", [leaseId, id]);
    });
  }

  clearLeasePins(leaseId: string): void {
    if (this.enabled()) this.db.run("DELETE FROM dependency_pins WHERE leaseId = ?", [leaseId]);
  }

  assertWritable(tuple: CacheTuple): void {
    if (this.enabled() && this.claimed(tuple)) throw new Error("Dependency entry is claimed");
  }

  recordPublication(tuple: CacheTuple, publication: DependencyCachePublication | undefined): void {
    if (!this.enabled()) return;
    const params = tupleParams(tuple);
    this.db.run(
      "DELETE FROM dependency_retained_entries WHERE (client, namespace, cacheKey) = (?, ?, ?)",
      params,
    );
    if (publication === undefined) return;
    this.db.run(
      `INSERT INTO dependency_retained_entries (client, namespace, cacheKey, owner, generation)
       VALUES (?, ?, ?, ?, ?)`,
      [...params, publication.owner, publication.generation],
    );
  }

  candidates(owner: string, cutoffS: number): CacheTuple[] {
    return this.db
      .query<CacheTuple, [string, number]>(
        `SELECT r.client, r.namespace, r.cacheKey ${eligible} ORDER BY r.namespace, r.cacheKey`,
      )
      .all(owner, cutoffS);
  }

  claim(tuple: CacheTuple, owner: string, cutoffS: number): DependencyCollectionClaim | undefined {
    return immediate(this.db, () => {
      const candidate = this.db
        .query<Candidate, [string, number, ...ReturnType<typeof tupleParams>]>(
          `SELECT r.*, e.manifestSha256 ${eligible} AND (r.client, r.namespace, r.cacheKey) = (?, ?, ?)`,
        )
        .get(owner, cutoffS, ...tupleParams(tuple));
      if (candidate === null) return undefined;
      const claimId = candidate.claimId ?? randomUUID();
      if (candidate.claimId === null)
        this.db.run(
          `UPDATE dependency_retained_entries SET claimId = ?
           WHERE (client, namespace, cacheKey) = (?, ?, ?)`,
          [claimId, ...tupleParams(tuple)],
        );
      return { ...candidate, claimId };
    });
  }

  complete(claimId: string): boolean {
    return immediate(this.db, () => {
      return (
        this.db
          .query(
            `DELETE FROM dependency_entries WHERE (client, namespace, cacheKey) = (
             SELECT client, namespace, cacheKey FROM dependency_retained_entries WHERE claimId = ?
           ) RETURNING cacheKey`,
          )
          .get(claimId) !== null
      );
    });
  }
}

export function writeDependencyView(
  db: Database,
  leaseId: string,
  view: CacheTuple & { members: readonly string[] },
): ReturnType<Database["run"]> {
  return db.run(
    `INSERT INTO dependency_views (leaseId, client, namespace, cacheKey, members)
     SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM leases WHERE id = ? AND state = 'active')
     ON CONFLICT (leaseId) DO UPDATE SET client = excluded.client,
       namespace = excluded.namespace, cacheKey = excluded.cacheKey, members = excluded.members`,
    [leaseId, ...tupleParams(view), JSON.stringify(view.members), leaseId],
  );
}
