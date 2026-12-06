import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import type { GenerationRecord } from "@llamactl/core/residency/generation-evidence";

import {
  RESIDENCY_INFERENCE_HOLD_SCHEMA_VERSION,
  RESIDENCY_LEASE_AUDIT_BUSY_TIMEOUT_MS,
} from "./store.js";

export type InferenceHoldState = "clear" | "current" | "prior" | "unknown";

export interface InferenceHoldReceipt {
  confirmCompletion(): boolean;
}

export interface InferenceHoldResolution {
  deleted: number;
  auditSeq: number;
}

export interface InferenceHolds {
  begin(
    workload: string,
    group?: string,
    engineGeneration?: GenerationRecord,
  ): InferenceHoldReceipt | undefined;
  state(workload: string): InferenceHoldState;
  recordedGenerations?(workload: string): readonly GenerationRecord[] | undefined;
  resolvePrior?(workload: string, reason: string): InferenceHoldResolution | undefined;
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
        engine_process_group_scope TEXT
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
}

// These holds have no expiry. Only the original receipt can settle a dial
// with confirmed completion; a new mount must treat prior holds as unresolved.
export function createDurableInferenceHolds(opts: {
  path: string;
  verifyJournal: () => string | undefined;
}): InferenceHolds & { initialize(): boolean } {
  const incarnation = randomUUID();
  let initialized = false;
  const withJournal = <T>(use: (db: Database) => T): T | undefined => {
    let db: Database | undefined;
    try {
      if (opts.verifyJournal() !== undefined) return undefined;
      db = new Database(opts.path, { readwrite: true, create: false });
      db.run(`PRAGMA busy_timeout = ${String(RESIDENCY_LEASE_AUDIT_BUSY_TIMEOUT_MS)}`);
      db.run("PRAGMA synchronous = FULL");
      if (opts.verifyJournal() !== undefined) return undefined;
      if (!initialized && schemaVersion(db) === 1) upgradeSchema(db);
      if (schemaVersion(db) !== RESIDENCY_INFERENCE_HOLD_SCHEMA_VERSION) return undefined;
      initialized = true;
      const result = use(db);
      return opts.verifyJournal() === undefined ? result : undefined;
    } catch {
      return undefined;
    } finally {
      db?.close();
    }
  };

  return {
    initialize: () =>
      withJournal((db) => {
        db.query("SELECT hold_id FROM inference_holds LIMIT 0").all();
        ensureHoldColumns(db);
        db.run(`
          CREATE TABLE IF NOT EXISTS inference_hold_audit (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            workload TEXT NOT NULL,
            scope TEXT NOT NULL CHECK (scope IN ('prior')),
            reason TEXT NOT NULL,
            deleted INTEGER NOT NULL,
            created_at_ms INTEGER NOT NULL
          )
        `);
        return true;
      }) === true,
    begin(workload, group, engineGeneration): InferenceHoldReceipt | undefined {
      if (workload.trim().length === 0) return undefined;
      const id = randomUUID();
      const inserted = withJournal((db) => {
        ensureHoldColumns(db);
        return (
          db.run(
            `INSERT INTO inference_holds (
               hold_id, workload, incarnation, group_name, engine_pid, engine_birth_id,
               engine_start_time_ms, engine_executable, engine_process_group_id,
               engine_process_group_scope
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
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
              workload,
              incarnation,
            ],
          ).changes === 1
        );
      });
      if (inserted !== true) return undefined;
      return {
        confirmCompletion: () =>
          withJournal(
            (db) =>
              db.run(
                "DELETE FROM inference_holds WHERE hold_id = ? AND workload = ? AND incarnation = ?",
                [id, workload, incarnation],
              ).changes === 1,
          ) === true,
      };
    },
    recordedGenerations(workload): readonly GenerationRecord[] | undefined {
      if (workload.trim().length === 0) return undefined;
      return withJournal((db) => {
        ensureHoldColumns(db);
        const rows = db
          .query<
            {
              engine_pid: number | null;
              engine_birth_id: string | null;
              engine_start_time_ms: number | null;
              engine_executable: string | null;
              engine_process_group_id: number | null;
              engine_process_group_scope: string | null;
            },
            [string]
          >(
            `SELECT DISTINCT
               engine_pid, engine_birth_id, engine_start_time_ms, engine_executable,
               engine_process_group_id, engine_process_group_scope
             FROM inference_holds WHERE workload = ?`,
          )
          .all(workload);
        if (
          rows.length === 0 ||
          rows.some(
            (row) =>
              row.engine_pid === null ||
              (row.engine_birth_id === null &&
                row.engine_start_time_ms === null &&
                row.engine_executable === null),
          )
        )
          return undefined;
        return rows.map((row) => ({
          pid: row.engine_pid as number,
          ...(row.engine_birth_id === null ? {} : { birthId: row.engine_birth_id }),
          ...(row.engine_start_time_ms === null ? {} : { startTimeMs: row.engine_start_time_ms }),
          ...(row.engine_executable === null ? {} : { executable: row.engine_executable }),
          ...(row.engine_process_group_id === null
            ? {}
            : { processGroupId: row.engine_process_group_id }),
          ...(row.engine_process_group_scope === null
            ? {}
            : { processGroupScope: row.engine_process_group_scope }),
        }));
      });
    },
    resolvePrior(workload, reason): InferenceHoldResolution | undefined {
      if (workload.trim().length === 0 || reason.trim().length === 0) return undefined;
      return withJournal((db) => {
        ensureHoldColumns(db);
        db.run(`
          CREATE TABLE IF NOT EXISTS inference_hold_audit (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            workload TEXT NOT NULL,
            scope TEXT NOT NULL CHECK (scope IN ('prior')),
            reason TEXT NOT NULL,
            deleted INTEGER NOT NULL,
            created_at_ms INTEGER NOT NULL
          )
        `);
        let resolution: InferenceHoldResolution | undefined;
        db.transaction(() => {
          const deleted = db.run(
            "DELETE FROM inference_holds WHERE workload = ? AND incarnation != ?",
            [workload, incarnation],
          ).changes;
          db.run(
            `INSERT INTO inference_hold_audit (workload, scope, reason, deleted, created_at_ms)
             VALUES (?, 'prior', ?, ?, ?)`,
            [workload, reason, deleted, Date.now()],
          );
          const row = db.query<{ seq: number }, []>("SELECT last_insert_rowid() AS seq").get();
          resolution = { deleted, auditSeq: row?.seq ?? 0 };
        }).immediate();
        return resolution;
      });
    },
    allClear: (group) =>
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
      }) === true,
    state(workload): InferenceHoldState {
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
    },
  };
}
