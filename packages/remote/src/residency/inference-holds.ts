import type { GenerationRecord } from "@llamactl/core/residency/generation-evidence";

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import {
  RESIDENCY_INFERENCE_HOLD_SCHEMA_VERSION,
  RESIDENCY_LEASE_AUDIT_BUSY_TIMEOUT_MS,
} from "./store.js";

export type InferenceHoldState = "clear" | "current" | "prior" | "unknown";

export type InferenceHoldGenerationEvidence = "unchanged" | "changed" | "gone";

export interface InferenceHoldReceipt {
  holdId: string;
  confirmCompletion(): boolean;
}

export interface InferenceHoldRecord {
  generation?: GenerationRecord | undefined;
  createdAtMs?: number | undefined;
}

export interface InferenceHoldResolution {
  deleted: number;
  auditSeq: number;
  deletedHoldIds: readonly string[];
}

export interface InferenceHoldResolutionPreview {
  holdIds: readonly string[];
  groupClearAfter: boolean;
}

export interface InferenceHoldResolutionPreviewInput {
  currentIncarnationHoldIds?: readonly string[] | undefined;
  group?: string | undefined;
}

export interface InferenceHoldResolutionInput {
  currentIncarnationHoldIds?: readonly string[] | undefined;
  verification?:
    | {
        engineGeneration: InferenceHoldGenerationEvidence;
        idleReads: number;
      }
    | undefined;
}

export interface InferenceHolds {
  begin(
    workload: string,
    group?: string,
    engineGeneration?: GenerationRecord,
  ): InferenceHoldReceipt | undefined;
  state(workload: string): InferenceHoldState;
  recordedGenerations?(workload: string): readonly GenerationRecord[] | undefined;
  recordedHolds?(workload: string): readonly InferenceHoldRecord[] | undefined;
  resolvePrior?(
    workload: string,
    reason: string,
    input?: InferenceHoldResolutionInput,
  ): InferenceHoldResolution | undefined;
  previewPrior?(
    workload: string,
    input?: InferenceHoldResolutionPreviewInput,
  ): InferenceHoldResolutionPreview | undefined;
  allClear?(group?: string): boolean;
}

function schemaVersion(db: Database): number | undefined {
  const versions = db.query<{ version: number }, []>("SELECT version FROM schema_version").all();
  return versions.length === 1 ? versions[0]?.version : undefined;
}

function upgradeSchema(db: Database): void {
  db.transaction(() => {
    // An older writable operation store must refuse this journal once it holds
    // inference evidence that the older runtime does not know to consult.
    if (schemaVersion(db) !== 1) return;
    db.run(`
      CREATE TABLE inference_holds (
        hold_id TEXT PRIMARY KEY NOT NULL,
        workload TEXT NOT NULL,
        incarnation TEXT NOT NULL,
        group_name TEXT,
        engine_pid INTEGER,
        engine_birth_id TEXT,
        engine_start_time_ms INTEGER,
        engine_executable TEXT,
        engine_process_group_id INTEGER,
        engine_process_group_scope TEXT,
        created_at_ms INTEGER
      )
    `);
    db.run("CREATE INDEX idx_inference_holds_workload ON inference_holds (workload)");
    db.run("UPDATE schema_version SET version = ?", [RESIDENCY_INFERENCE_HOLD_SCHEMA_VERSION]);
  }).immediate();
}

function ensureHoldColumns(db: Database): void {
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(inference_holds)").all();
  if (!columns.some((column) => column.name === "group_name")) {
    db.run("ALTER TABLE inference_holds ADD COLUMN group_name TEXT");
  }
  if (!columns.some((column) => column.name === "engine_pid")) {
    db.run("ALTER TABLE inference_holds ADD COLUMN engine_pid INTEGER");
  }
  if (!columns.some((column) => column.name === "engine_birth_id")) {
    db.run("ALTER TABLE inference_holds ADD COLUMN engine_birth_id TEXT");
  }
  if (!columns.some((column) => column.name === "engine_start_time_ms")) {
    db.run("ALTER TABLE inference_holds ADD COLUMN engine_start_time_ms INTEGER");
  }
  if (!columns.some((column) => column.name === "engine_executable")) {
    db.run("ALTER TABLE inference_holds ADD COLUMN engine_executable TEXT");
  }
  if (!columns.some((column) => column.name === "engine_process_group_id")) {
    db.run("ALTER TABLE inference_holds ADD COLUMN engine_process_group_id INTEGER");
  }
  if (!columns.some((column) => column.name === "engine_process_group_scope")) {
    db.run("ALTER TABLE inference_holds ADD COLUMN engine_process_group_scope TEXT");
  }
  if (!columns.some((column) => column.name === "created_at_ms")) {
    db.run("ALTER TABLE inference_holds ADD COLUMN created_at_ms INTEGER");
  }
}

type HoldRow = {
  hold_id: string;
  incarnation: string;
  engine_pid: number | null;
  engine_birth_id: string | null;
  engine_start_time_ms: number | null;
  engine_executable: string | null;
  engine_process_group_id: number | null;
  engine_process_group_scope: string | null;
  created_at_ms: number | null;
};

function rowGeneration(row: HoldRow): GenerationRecord | undefined {
  if (
    row.engine_pid === null ||
    (row.engine_birth_id === null &&
      row.engine_start_time_ms === null &&
      row.engine_executable === null)
  )
    return undefined;
  return {
    pid: row.engine_pid,
    ...(row.engine_birth_id === null ? {} : { birthId: row.engine_birth_id }),
    ...(row.engine_start_time_ms === null ? {} : { startTimeMs: row.engine_start_time_ms }),
    ...(row.engine_executable === null ? {} : { executable: row.engine_executable }),
    ...(row.engine_process_group_id === null
      ? {}
      : { processGroupId: row.engine_process_group_id }),
    ...(row.engine_process_group_scope === null
      ? {}
      : { processGroupScope: row.engine_process_group_scope }),
  };
}

function readHoldRows(db: Database, workload: string): HoldRow[] {
  return db
    .query<HoldRow, [string]>(
      `SELECT
         hold_id, incarnation, engine_pid, engine_birth_id, engine_start_time_ms,
         engine_executable, engine_process_group_id, engine_process_group_scope, created_at_ms
       FROM inference_holds WHERE workload = ?`,
    )
    .all(workload);
}

function holdRecords(rows: readonly HoldRow[]): InferenceHoldRecord[] {
  return rows.map((row) => {
    const generation = rowGeneration(row);
    return {
      ...(generation === undefined ? {} : { generation }),
      ...(row.created_at_ms === null ? {} : { createdAtMs: row.created_at_ms }),
    };
  });
}

function ensureAuditTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS inference_hold_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      workload TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('prior')),
      reason TEXT NOT NULL,
      deleted INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      detail TEXT
    )
  `);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(inference_hold_audit)").all();
  if (!columns.some((column) => column.name === "detail")) {
    db.run("ALTER TABLE inference_hold_audit ADD COLUMN detail TEXT");
  }
}

type DurableInferenceHoldOptions = {
  path: string;
  verifyJournal: () => string | undefined;
};

// columnsReady caches the column migration for this journal: journal
// identity is verified on every access, so a replaced file never reuses it.
type JournalState = { initialized: boolean; columnsReady: boolean };
type JournalAccess = <T>(use: (db: Database) => T) => T | undefined;

function createJournalAccess(
  opts: DurableInferenceHoldOptions,
  state: JournalState,
): JournalAccess {
  return <T>(use: (db: Database) => T): T | undefined => {
    let db: Database | undefined;
    try {
      if (opts.verifyJournal() !== undefined) return undefined;
      db = new Database(opts.path, { readwrite: true, create: false });
      db.run(`PRAGMA busy_timeout = ${String(RESIDENCY_LEASE_AUDIT_BUSY_TIMEOUT_MS)}`);
      db.run("PRAGMA synchronous = FULL");
      if (opts.verifyJournal() !== undefined) return undefined;
      if (!state.initialized && schemaVersion(db) === 1) upgradeSchema(db);
      if (schemaVersion(db) !== RESIDENCY_INFERENCE_HOLD_SCHEMA_VERSION) return undefined;
      state.initialized = true;
      if (!state.columnsReady) {
        ensureHoldColumns(db);
        state.columnsReady = true;
      }
      const result = use(db);
      return opts.verifyJournal() === undefined ? result : undefined;
    } catch {
      return undefined;
    } finally {
      db?.close();
    }
  };
}

function initializeDurableHolds(withJournal: JournalAccess): boolean {
  return (
    withJournal((db) => {
      db.query("SELECT hold_id FROM inference_holds LIMIT 0").all();
      ensureAuditTable(db);
      return true;
    }) === true
  );
}

function beginDurableHold(
  withJournal: JournalAccess,
  incarnation: string,
  workload: string,
  group: string | undefined,
  engineGeneration: GenerationRecord | undefined,
): InferenceHoldReceipt | undefined {
  if (workload.trim().length === 0) return undefined;
  const id = randomUUID();
  const createdAtMs = Date.now();
  const inserted = withJournal((db) => {
    return (
      db.run(
        `INSERT INTO inference_holds (
           hold_id, workload, incarnation, group_name, engine_pid, engine_birth_id,
           engine_start_time_ms, engine_executable, engine_process_group_id,
           engine_process_group_scope, created_at_ms
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
           SELECT 1 FROM inference_holds WHERE workload = ? AND incarnation != ?
         )`,
        [
          id,
          workload,
          incarnation,
          group ?? null,
          engineGeneration?.pid ?? null,
          engineGeneration?.birthId ?? null,
          engineGeneration?.startTimeMs ?? null,
          engineGeneration?.executable ?? null,
          engineGeneration?.processGroupId ?? null,
          engineGeneration?.processGroupScope ?? null,
          createdAtMs,
          workload,
          incarnation,
        ],
      ).changes === 1
    );
  });
  if (inserted !== true) return undefined;
  return {
    holdId: id,
    confirmCompletion: () =>
      withJournal(
        (db) =>
          db.run(
            "DELETE FROM inference_holds WHERE hold_id = ? AND workload = ? AND incarnation = ?",
            [id, workload, incarnation],
          ).changes === 1,
      ) === true,
  };
}

function recordedDurableGenerations(
  withJournal: JournalAccess,
  workload: string,
): readonly GenerationRecord[] | undefined {
  if (workload.trim().length === 0) return undefined;
  return withJournal((db) => {
    const records = holdRecords(readHoldRows(db, workload));
    if (records.length === 0 || records.some((row) => row.generation === undefined)) {
      return undefined;
    }
    return [
      ...new Map(records.map((row) => [JSON.stringify(row.generation), row.generation])).values(),
    ].filter((generation): generation is GenerationRecord => generation !== undefined);
  });
}

function recordedDurableHolds(
  withJournal: JournalAccess,
  workload: string,
): readonly InferenceHoldRecord[] | undefined {
  if (workload.trim().length === 0) return undefined;
  return withJournal((db) => {
    const rows = readHoldRows(db, workload);
    return rows.length === 0 ? undefined : holdRecords(rows);
  });
}

function settledHoldIds(ids: readonly string[] | undefined): ReadonlySet<string> {
  return new Set((ids ?? []).filter((id) => id.length > 0));
}

// The rows a resolution deletes: every prior-incarnation row of the workload
// plus the current-incarnation rows of dispatches that already settled.
function resolvableRows(
  db: Database,
  incarnation: string,
  workload: string,
  settledCurrent: ReadonlySet<string>,
): HoldRow[] {
  return readHoldRows(db, workload).filter(
    (row) => row.incarnation !== incarnation || settledCurrent.has(row.hold_id),
  );
}

function previewPriorDurableHold(
  withJournal: JournalAccess,
  incarnation: string,
  workload: string,
  input: InferenceHoldResolutionPreviewInput | undefined,
): InferenceHoldResolutionPreview | undefined {
  if (workload.trim().length === 0) return undefined;
  const settledCurrent = settledHoldIds(input?.currentIncarnationHoldIds);
  return withJournal((db) => {
    const holdIds = resolvableRows(db, incarnation, workload, settledCurrent).map(
      (row) => row.hold_id,
    );
    const deleting = new Set(holdIds);
    const group = input?.group;
    // Same scope as allClear: rows written before group tracking block every group.
    const remaining =
      group === undefined
        ? db.query<{ hold_id: string }, []>("SELECT hold_id FROM inference_holds").all()
        : db
            .query<
              { hold_id: string },
              [string]
            >("SELECT hold_id FROM inference_holds WHERE group_name = ? OR group_name IS NULL")
            .all(group);
    return {
      holdIds,
      groupClearAfter: remaining.every((row) => deleting.has(row.hold_id)),
    };
  });
}

function resolvePriorDurableHold(
  withJournal: JournalAccess,
  incarnation: string,
  workload: string,
  reason: string,
  input: InferenceHoldResolutionInput | undefined,
): InferenceHoldResolution | undefined {
  if (workload.trim().length === 0 || reason.trim().length === 0) return undefined;
  const settledCurrent = settledHoldIds(input?.currentIncarnationHoldIds);
  return withJournal((db) => {
    ensureAuditTable(db);
    let resolution: InferenceHoldResolution | undefined;
    db.transaction(() => {
      const rows = resolvableRows(db, incarnation, workload, settledCurrent);
      let deleted = 0;
      const deletedHoldIds: string[] = [];
      for (const row of rows) {
        const changes = db.run("DELETE FROM inference_holds WHERE hold_id = ?", [
          row.hold_id,
        ]).changes;
        deleted += changes;
        if (changes === 1) deletedHoldIds.push(row.hold_id);
      }
      const detail = JSON.stringify({
        deletedRows: rows.map((row) => ({
          hold_id: row.hold_id,
          incarnation: row.incarnation,
          engine_pid: row.engine_pid,
          birth_id: row.engine_birth_id,
          start_time: row.engine_start_time_ms,
        })),
        resolvingIncarnation: incarnation,
        verification: input?.verification ?? null,
      });
      db.run(
        `INSERT INTO inference_hold_audit (workload, scope, reason, deleted, created_at_ms, detail)
         VALUES (?, 'prior', ?, ?, ?, ?)`,
        [workload, reason, deleted, Date.now(), detail],
      );
      const row = db.query<{ seq: number }, []>("SELECT last_insert_rowid() AS seq").get();
      resolution = { deleted, auditSeq: row?.seq ?? 0, deletedHoldIds };
    }).immediate();
    return resolution;
  });
}

function durableHoldsAllClear(withJournal: JournalAccess, group: string | undefined): boolean {
  return (
    withJournal((db) => {
      if (group === undefined) {
        return db.query("SELECT 1 FROM inference_holds LIMIT 1").get() === null;
      }
      return (
        db
          .query<
            { one: number },
            [string]
          >("SELECT 1 AS one FROM inference_holds WHERE group_name = ? OR group_name IS NULL LIMIT 1")
          .get(group) === null
      );
    }) === true
  );
}

function durableHoldState(
  withJournal: JournalAccess,
  incarnation: string,
  workload: string,
): InferenceHoldState {
  if (workload.trim().length === 0) return "unknown";
  return (
    withJournal((db): InferenceHoldState => {
      const result = db
        .query<
          { prior: number | null },
          [string, string]
        >("SELECT MAX(incarnation != ?) AS prior FROM inference_holds WHERE workload = ?")
        .get(incarnation, workload);
      if (result === null) return "unknown";
      if (result.prior === null) return "clear";
      return result.prior === 0 ? "current" : "prior";
    }) ?? "unknown"
  );
}

// These holds have no expiry. Only the original receipt can settle a dial
// with confirmed completion; a new mount must treat prior holds as unresolved.
export function createDurableInferenceHolds(opts: DurableInferenceHoldOptions): InferenceHolds & {
  initialize(): boolean;
} {
  const incarnation = randomUUID();
  const withJournal = createJournalAccess(opts, { initialized: false, columnsReady: false });
  return {
    initialize: () => initializeDurableHolds(withJournal),
    begin: (workload, group, engineGeneration) =>
      beginDurableHold(withJournal, incarnation, workload, group, engineGeneration),
    recordedGenerations: (workload) => recordedDurableGenerations(withJournal, workload),
    recordedHolds: (workload) => recordedDurableHolds(withJournal, workload),
    resolvePrior: (workload, reason, input) =>
      resolvePriorDurableHold(withJournal, incarnation, workload, reason, input),
    previewPrior: (workload, input) =>
      previewPriorDurableHold(withJournal, incarnation, workload, input),
    allClear: (group) => durableHoldsAllClear(withJournal, group),
    state: (workload) => durableHoldState(withJournal, incarnation, workload),
  };
}
