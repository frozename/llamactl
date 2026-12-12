import type { Database } from "bun:sqlite";

import type { LeaseEvent, StoredLease } from "./lease-schema.js";
import type { WorkspaceState } from "./workspace-state.js";

type Admit<Failure> = {
  id: string;
  client: string;
  execId?: string;
  idleNeutral: boolean;
  requiresReady: boolean;
  check: (row: StoredLease | null) => Failure | undefined;
  conflict: () => boolean;
};
type Terminal = "preempted" | "lease_invalid";
type Decision<Failure> =
  { ok: true } | { ok: false; code: Failure | Terminal | "unavailable" | "replay" };
type Mutate = <T extends object>(
  client: string,
  operation: (now: number) => T,
) => T & { transitions: LeaseEvent[] };

export class LeaseActivityStore {
  private readonly db: Database;
  private readonly mutate: Mutate;
  private readonly lookup: (id: string) => StoredLease | null;
  private readonly workspace: (id: string) => WorkspaceState;

  constructor(
    db: Database,
    mutate: Mutate,
    lookup: (id: string) => StoredLease | null,
    workspace: (id: string) => WorkspaceState,
  ) {
    this.db = db;
    this.mutate = mutate;
    this.lookup = lookup;
    this.workspace = workspace;
  }

  admit<Failure extends string>(
    input: Admit<Failure>,
  ): Decision<Failure> & {
    transitions: LeaseEvent[];
  } {
    return this.mutate<Decision<Failure>>(input.client, () => this.claim(input));
  }

  private claim<Failure>({
    id,
    client,
    execId,
    idleNeutral,
    requiresReady,
    check,
    conflict,
  }: Admit<Failure>): Decision<Failure> {
    const lease = this.lookup(id);
    const rejected = check(lease);
    if (rejected !== undefined) return { ok: false, code: rejected };
    if (lease?.client !== client) return { ok: false, code: "lease_invalid" };
    if (lease.state === "preempted") return { ok: false, code: "preempted" };
    if (lease.state !== "active") return { ok: false, code: "lease_invalid" };
    if ((requiresReady && !this.workspace(id).ready) || conflict())
      return { ok: false, code: "unavailable" };
    if (execId !== undefined && !this.recordId(id, execId)) return { ok: false, code: "replay" };
    if (!idleNeutral) {
      this.db.run("UPDATE leases SET busy = busy + 1 WHERE id = ?", [id]);
    }
    return { ok: true };
  }

  private recordId(id: string, execId: string): boolean {
    return (
      this.db.run(
        "INSERT INTO exec_ids (leaseId, execId) VALUES (?, ?) ON CONFLICT (leaseId, execId) DO NOTHING",
        [id, execId],
      ).changes === 1
    );
  }

  release(
    id: string,
    client: string,
    refresh: boolean,
    idleNeutral: boolean,
  ): { changed: boolean; terminal: Terminal | undefined; transitions: LeaseEvent[] } {
    return this.mutate(client, (now) => {
      const changed =
        !idleNeutral &&
        this.db.run(
          `UPDATE leases SET busy = busy - 1, lastActivityS = CASE WHEN ? THEN ? ELSE lastActivityS END
        WHERE id = ? AND client = ? AND state = 'active' AND busy > 0`,
          [refresh ? 1 : 0, now, id, client],
        ).changes === 1;
      const lease = this.lookup(id);
      const terminal: Terminal | undefined =
        lease?.client !== client
          ? "lease_invalid"
          : lease.state === "preempted"
            ? "preempted"
            : lease.state !== "active"
              ? "lease_invalid"
              : undefined;
      return { changed, terminal };
    });
  }
}
