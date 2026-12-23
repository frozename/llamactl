import type { Database } from "bun:sqlite";

import {
  type AcquireRequest,
  type Flavour,
  FlavourSchema,
  LeaseSchema,
  type NodeSandboxRefusal,
  NodeSandboxRefusalSchema,
  OpaqueCursor,
  type Resources,
  ResourcesSchema,
  type SandboxExecClaimsV1,
  SandboxExecClaimsV1Schema,
  type SandboxKind,
  SandboxKindSchema,
} from "@cell/contract";

import { MIGRATE_OUTBOX_CURSORS } from "./lease-events-sql.js";
import { LeaseStoreError } from "./lease-store-error.js";
import { immediate } from "./lease-transactions.js";

const WORKSPACE_COLUMNS = `
    manifest TEXT NOT NULL,
    ready INTEGER NOT NULL CHECK (ready IN (0, 1)),
    generation INTEGER NOT NULL CHECK (generation >= ready)
`;

const MIGRATIONS = [
  `CREATE TABLE leases (
    id TEXT PRIMARY KEY, client TEXT NOT NULL, kind TEXT NOT NULL, class TEXT NOT NULL,
    pool TEXT NOT NULL, slot TEXT NOT NULL, memGiB INTEGER NOT NULL, cpuPct INTEGER NOT NULL,
    createdAtS INTEGER NOT NULL, expiresAtS INTEGER NOT NULL, maxTtlS INTEGER NOT NULL,
    idleTtlS INTEGER, lastActivityS INTEGER NOT NULL, state TEXT NOT NULL,
    reason TEXT, busy INTEGER NOT NULL DEFAULT 0, cleanupPending INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE UNIQUE INDEX occupied_slots ON leases (pool, slot)
    WHERE state = 'active' OR cleanupPending = 1;
  CREATE INDEX client_leases ON leases (client, id);
  CREATE TABLE retired (
    pool TEXT NOT NULL, slot TEXT NOT NULL, reason TEXT NOT NULL, atS INTEGER NOT NULL,
    PRIMARY KEY (pool, slot)
  ) STRICT;
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, leaseId TEXT NOT NULL REFERENCES leases(id),
    client TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT, atS INTEGER NOT NULL, expiresAtS INTEGER
  ) STRICT;
  CREATE INDEX client_events ON events (client, id);`,
  `ALTER TABLE leases ADD COLUMN memoryGiB REAL NOT NULL DEFAULT 0;
  UPDATE leases SET memoryGiB = memGiB;
  ALTER TABLE leases DROP COLUMN memGiB;
  ALTER TABLE leases RENAME COLUMN memoryGiB TO memGiB;
  ALTER TABLE leases ADD COLUMN flavour TEXT;
  ALTER TABLE leases ADD COLUMN effectivePriority INTEGER;
  ALTER TABLE leases ADD COLUMN preemptible INTEGER;`,
  `CREATE TABLE IF NOT EXISTS workspaces (
    leaseId TEXT PRIMARY KEY REFERENCES leases(id),${WORKSPACE_COLUMNS}
  ) STRICT;`,
  `CREATE TABLE workspaces_with_cascade (
    leaseId TEXT PRIMARY KEY REFERENCES leases(id) ON DELETE CASCADE,${WORKSPACE_COLUMNS}
  ) STRICT;
  INSERT INTO workspaces_with_cascade
    SELECT w.* FROM workspaces AS w JOIN leases AS l ON w.leaseId = l.id WHERE l.state = 'active';
  DROP TABLE workspaces;
  ALTER TABLE workspaces_with_cascade RENAME TO workspaces;`,
  // Pre-v5 rows cannot prove ownership and remain for deferred orphan handling.
  `ALTER TABLE leases ADD COLUMN endedAtS INTEGER;
  UPDATE leases SET endedAtS = ends.atS FROM (
    SELECT leaseId, MAX(atS) AS atS FROM events
    WHERE kind IN ('release', 'expire', 'preempt') GROUP BY leaseId
  ) AS ends WHERE state <> 'active' AND id = ends.leaseId;
  ALTER TABLE leases ADD COLUMN workspaceOwned INTEGER NOT NULL DEFAULT 0
    CHECK (workspaceOwned IN (0, 1));
  CREATE TRIGGER require_workspace_owner BEFORE INSERT ON leases WHEN NEW.workspaceOwned <> 1
    BEGIN SELECT RAISE(ABORT, 'lease workspace ownership is required'); END;
  CREATE TABLE workspace_gc (
    leaseId TEXT PRIMARY KEY REFERENCES leases(id),
    state TEXT NOT NULL CHECK (state IN ('claimed', 'removing', 'reaped', 'absent')),
    bytes INTEGER CHECK (bytes >= 0),
    inodes INTEGER CHECK (inodes >= 0),
    atS INTEGER NOT NULL,
    CHECK ((state IN ('removing', 'reaped')) = (bytes IS NOT NULL AND inodes IS NOT NULL)),
    CHECK ((bytes IS NULL) = (inodes IS NULL))
  ) STRICT;
  CREATE INDEX workspace_gc_order ON leases (endedAtS, id)
    WHERE workspaceOwned = 1 AND state IN ('released', 'expired', 'preempted') AND cleanupPending = 0;`,
  MIGRATE_OUTBOX_CURSORS,
  // Interim v6 control-plane builds stored issued verbs alongside resources in an envelope.
  `ALTER TABLE leases ADD COLUMN execVerbs TEXT;
  UPDATE leases SET execVerbs = limits -> '$.execVerbs', limits = limits -> '$.limits'
  WHERE CASE WHEN json_valid(limits) THEN json_type(limits, '$.execVerbs') IS NOT NULL ELSE 0 END;`,
  `CREATE TABLE IF NOT EXISTS exec_ids (
    leaseId TEXT NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
    execId TEXT NOT NULL,
    PRIMARY KEY (leaseId, execId)
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS dependency_entries (
    client TEXT NOT NULL,
    namespace TEXT NOT NULL CHECK (length(namespace) = 64),
    cacheKey TEXT NOT NULL CHECK (length(cacheKey) = 64),
    manifestSha256 TEXT NOT NULL CHECK (length(manifestSha256) = 64),
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    inodes INTEGER NOT NULL CHECK (inodes >= 0),
    createdAtS INTEGER NOT NULL,
    lastUsedAtS INTEGER NOT NULL,
    PRIMARY KEY (client, namespace, cacheKey)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS dependency_quarantine (
    client TEXT NOT NULL,
    namespace TEXT NOT NULL CHECK (length(namespace) = 64),
    cacheKey TEXT NOT NULL CHECK (length(cacheKey) = 64),
    untilS INTEGER NOT NULL,
    reason TEXT NOT NULL,
    PRIMARY KEY (client, namespace, cacheKey)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS dependency_views (
    leaseId TEXT PRIMARY KEY REFERENCES leases(id) ON DELETE CASCADE,
    client TEXT NOT NULL,
    namespace TEXT NOT NULL CHECK (length(namespace) = 64),
    cacheKey TEXT NOT NULL CHECK (length(cacheKey) = 64),
    members TEXT NOT NULL CHECK (json_valid(members) AND json_type(members) = 'array')
  ) STRICT;`,
];

export const LEASE_SCHEMA_VERSION = MIGRATIONS.length;

type LeaseState = "active" | "released" | "expired" | "preempted";
const EXPIRY_REASONS = [
  "absolute",
  "idle",
  "unit_missing",
  "workspace_unrecoverable",
  "workspace_publish_pending",
  "workspace_marker_check_failed",
  "workspace_row_missing",
  "workspace_row_corrupt",
  "workspace_unready",
] as const;
export type ExpiryReason = (typeof EXPIRY_REASONS)[number];
export type StoredAdmission = {
  flavour: Flavour;
  effectivePriority: AcquireRequest["priority"];
  preemptible: boolean;
};

export type StoredGrantSnapshot = {
  tag: string;
  workspaceKey: string;
  limits: Resources;
  execVerbs?: SandboxExecClaimsV1["verbs"];
};

export type StoredLease = {
  id: string;
  client: string;
  kind: SandboxKind;
  class: string;
  pool: string;
  slot: string;
  memGiB: number;
  cpuPct: number;
  createdAtS: number;
  expiresAtS: number;
  maxTtlS: number;
  idleTtlS: number | null;
  lastActivityS: number;
  state: LeaseState;
  reason: ExpiryReason | null;
  cleanupPending: boolean;
  admission?: StoredAdmission;
  /** A legacy row without a snapshot cannot be rendered as a contract Lease. */
  grant: StoredGrantSnapshot | null;
};

type RawLease = Omit<StoredLease, "cleanupPending" | "admission" | "grant"> & {
  cleanupPending: 0 | 1;
  busy: number;
  flavour: unknown;
  effectivePriority: unknown;
  preemptible: unknown;
  endedAtS: unknown;
  workspaceOwned: unknown;
  tag: unknown;
  workspaceKey: unknown;
  limits: unknown;
  execVerbs: string | null;
};

const EVENT_KINDS = [
  "acquire",
  "renew",
  "release",
  "expire",
  "preempt",
  "cleaned",
  "retire",
  "reap",
  "oom",
  "refuse",
] as const;
type LeaseEventKind = Exclude<(typeof EVENT_KINDS)[number], "refuse">;
type EventPosition = {
  id: number;
  cursor: string;
  client: string;
  atS: number;
};
type LifecycleEvent = EventPosition & {
  kind: LeaseEventKind;
  leaseId: string;
  reason: string | null;
  expiresAtS: number | null;
};
type RefusalEvent = EventPosition & {
  kind: "refuse";
  leaseId: null;
  reason: NodeSandboxRefusal;
  expiresAtS: null;
};
export type LeaseEvent = LifecycleEvent | RefusalEvent;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

export function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function isPositiveInteger(value: unknown): value is number {
  return isInteger(value) && value > 0;
}

export function isFiniteMemory(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validGrant(row: Record<string, unknown>): boolean {
  return (
    ["id", "client", "class", "pool", "slot"].every((key) => isText(row[key])) &&
    SandboxKindSchema.safeParse(row["kind"]).success &&
    isFiniteMemory(row["memGiB"]) &&
    row["memGiB"] > 0 &&
    ["cpuPct", "maxTtlS"].every((key) => isPositiveInteger(row[key])) &&
    (row["idleTtlS"] === null || isPositiveInteger(row["idleTtlS"])) &&
    ["createdAtS", "expiresAtS", "lastActivityS"].every((key) => isInteger(row[key]))
  );
}

function validLifecycle(row: Record<string, unknown>): row is RawLease {
  const { state, reason, cleanupPending, busy } = row;
  if ((cleanupPending !== 0 && cleanupPending !== 1) || !isInteger(busy) || busy < 0) {
    return false;
  }
  if (state === "expired") {
    return busy === 0 && EXPIRY_REASONS.some((candidate) => candidate === reason);
  }
  if (state === "active") {
    return reason === null && cleanupPending === 0;
  }
  return busy === 0 && reason === null && (state === "released" || state === "preempted");
}

function parseAdmission(
  flavour: unknown,
  priority: unknown,
  preemptible: unknown,
): StoredAdmission | undefined {
  if (flavour === null && priority === null && preemptible === null) return undefined;
  if (
    (priority !== 0 && priority !== 1 && priority !== 2 && priority !== 3) ||
    (preemptible !== 0 && preemptible !== 1)
  ) {
    throw new Error("Invalid stored lease admission");
  }
  return {
    flavour: FlavourSchema.parse(flavour),
    effectivePriority: priority,
    preemptible: preemptible === 1,
  };
}

function decodeGrantJson(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    throw new Error("Invalid stored lease grant snapshot");
  }
}

function parseSnapshot(
  tag: unknown,
  workspaceKey: unknown,
  limits: unknown,
  execVerbs: string | null,
): StoredGrantSnapshot | null {
  if (tag === null && workspaceKey === null && limits === null && execVerbs === null) return null;
  const parsedTag = LeaseSchema.shape.tag.safeParse(tag);
  const parsedKey = LeaseSchema.shape.workspaceKey.safeParse(workspaceKey);
  const parsedLimits = ResourcesSchema.safeParse(
    typeof limits === "string" ? decodeGrantJson(limits) : null,
  );
  if (!parsedTag.success || !parsedKey.success || !parsedLimits.success) {
    throw new Error("Invalid stored lease grant snapshot");
  }
  const snapshot = { tag: parsedTag.data, workspaceKey: parsedKey.data, limits: parsedLimits.data };
  return execVerbs === null
    ? snapshot
    : {
        ...snapshot,
        execVerbs: SandboxExecClaimsV1Schema.shape.verbs.parse(decodeGrantJson(execVerbs)),
      };
}

export function parseLease(row: unknown): StoredLease {
  if (!isRecord(row) || !validGrant(row) || !validLifecycle(row)) {
    throw new Error("Invalid stored lease row");
  }
  const {
    busy: _busy,
    cleanupPending,
    flavour,
    effectivePriority,
    preemptible,
    endedAtS: _endedAtS,
    workspaceOwned: _workspaceOwned,
    tag,
    workspaceKey,
    limits,
    execVerbs,
    ...lease
  } = row;
  const admission = parseAdmission(flavour, effectivePriority, preemptible);
  return {
    ...lease,
    cleanupPending: cleanupPending === 1,
    ...(admission === undefined ? {} : { admission }),
    grant: parseSnapshot(tag, workspaceKey, limits, execVerbs),
  };
}

function parseEventPosition({ id, client, atS, cursor }: Record<string, unknown>): EventPosition {
  const decoded = OpaqueCursor.safeParse(cursor);
  if (!isPositiveInteger(id) || typeof client !== "string" || !isInteger(atS) || !decoded.success) {
    throw new Error("Invalid lease event row");
  }
  return { id, client, atS, cursor: decoded.data };
}

function parseEventExpiry(kind: LeaseEventKind, expiresAtS: unknown): number | null {
  if (kind === "acquire" || kind === "renew") {
    if (isInteger(expiresAtS)) return expiresAtS;
  } else if (expiresAtS === null) {
    return null;
  }
  throw new Error("Invalid lease event row");
}

function parseRefusal(
  position: EventPosition,
  { leaseId, reason, expiresAtS }: Record<string, unknown>,
): RefusalEvent {
  const refusal = NodeSandboxRefusalSchema.safeParse(reason);
  if (
    leaseId !== null ||
    expiresAtS !== null ||
    !refusal.success ||
    !LeaseSchema.shape.client.safeParse(position.client).success
  ) {
    throw new Error("Invalid lease event row");
  }
  return { ...position, kind: "refuse", leaseId, reason: refusal.data, expiresAtS };
}

export function parseEvent(row: unknown): LeaseEvent {
  if (!isRecord(row)) throw new Error("Invalid lease event row");
  const position = parseEventPosition(row);
  const { leaseId, reason, expiresAtS } = row;
  const kind = EVENT_KINDS.find((candidate) => candidate === row["kind"]);
  if (kind === "refuse") return parseRefusal(position, row);
  if (
    kind === undefined ||
    !isText(position.client) ||
    !isText(leaseId) ||
    (reason !== null && !isText(reason))
  ) {
    throw new Error("Invalid lease event row");
  }
  return { ...position, kind, leaseId, reason, expiresAtS: parseEventExpiry(kind, expiresAtS) };
}

function schemaVersion(db: Database): number {
  const row: unknown = db.query("PRAGMA user_version").get();
  if (!isRecord(row) || !isInteger(row["user_version"]) || row["user_version"] < 0) {
    throw new LeaseStoreError(
      "schema-version-invalid",
      "Invalid lease database schema version",
      undefined,
      LEASE_SCHEMA_VERSION,
    );
  }
  const version = row["user_version"];
  if (version > LEASE_SCHEMA_VERSION) {
    throw new LeaseStoreError(
      "schema-newer-than-build",
      `Unsupported lease database schema version ${String(version)}`,
      version,
      LEASE_SCHEMA_VERSION,
    );
  }
  return version;
}

export function migrate(db: Database): void {
  if (schemaVersion(db) === LEASE_SCHEMA_VERSION) {
    return;
  }
  immediate(db, () => {
    const version = schemaVersion(db);
    for (const [index, sql] of MIGRATIONS.entries()) {
      if (index >= version) {
        db.run(sql);
        db.run(`PRAGMA user_version = ${String(index + 1)}`);
      }
    }
  });
}
