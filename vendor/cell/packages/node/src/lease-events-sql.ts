// §3.3: "`events` follows a separate sequence per client on each node.
// Give each event a unique opaque cursor in that sequence using only `[A-Za-z0-9_-]`;
// clients must not sort or derive IDs or observe a shared sequence."
// The row ID orders the local outbox only. A cursor carries no position or client information.
const EVENT_CURSOR_SQL = "('e_' || lower(hex(randomblob(16))))";

export const MIGRATE_OUTBOX_CURSORS = `
  ALTER TABLE leases ADD COLUMN tag TEXT;
  ALTER TABLE leases ADD COLUMN workspaceKey TEXT;
  ALTER TABLE leases ADD COLUMN limits TEXT;

  ALTER TABLE events RENAME TO events_v5;
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, leaseId TEXT REFERENCES leases(id),
    client TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT, atS INTEGER NOT NULL, expiresAtS INTEGER,
    cursor TEXT NOT NULL UNIQUE,
    CHECK ((kind = 'refuse') = (leaseId IS NULL))
  ) STRICT;
  -- Preserve the old high-water mark even when its last row is no longer retained.
  INSERT INTO sqlite_sequence (name, seq) SELECT 'events', seq FROM sqlite_sequence
    WHERE name = 'events_v5';
  INSERT INTO events (id, leaseId, client, kind, reason, atS, expiresAtS, cursor)
    SELECT id, leaseId, client, kind, reason, atS, expiresAtS, ${EVENT_CURSOR_SQL} FROM events_v5;
  DROP TABLE events_v5;
  CREATE INDEX client_events ON events (client, id);
`;

export const INSERT_LEASE_EVENT = `
  INSERT INTO events (leaseId, client, kind, reason, atS, expiresAtS, cursor)
  VALUES (?, ?, ?, ?, ?, ?, ${EVENT_CURSOR_SQL}) RETURNING *
`;

// §3.3: "Replay strictly after the supplied `lastEventId`, then continue with live events
// without a gap. Start with new events if no cursor is supplied. A cursor not both retained
// and visible to that caller returns `BAD_REQUEST`."
export const FIND_VISIBLE_EVENT = `
  SELECT * FROM events WHERE cursor = ? AND client = ? AND kind NOT IN ('cleaned', 'retire')
`;

export const INSERT_REAP_EVENT = `
  INSERT INTO events (leaseId, client, kind, atS, cursor)
  SELECT id, client, 'reap', ?, ${EVENT_CURSOR_SQL} FROM leases WHERE id = ?
  RETURNING *
`;
