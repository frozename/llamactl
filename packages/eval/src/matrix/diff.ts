#!/usr/bin/env bun
/**
 * Render a head-to-head comparison of matrix bench runs.
 *
 * Usage:
 *   bun packages/eval/src/matrix/diff.ts \
 *     [--db packages/eval/results/matrix.db] \
 *     [--models model1,model2,...] \
 *     [--workloads workload1,workload2,...] \
 *     [--format md|csv|json] \
 *     [--all-runs]
 *
 * Without --models, lists every model present in the DB. Without
 * --workloads, lists every workload. Without --all-runs, picks the
 * latest run per (model, workload).
 * Flags take `--flag value` or `--flag=value`.
 */

import { Database, type SQLQueryBindings } from "bun:sqlite";

import type { MetricValue } from "./types.js";

import { existsSync } from "../safe-fs.js";
import { unscoredCellReason } from "./cell-unavailable-reason.js";
import { mdCell } from "./md-cell.js";

export interface DiffArgs {
  db: string;
  models?: string[];
  workloads?: string[];
  format: "md" | "csv" | "json";
  allRuns: boolean;
}

export interface Cell {
  run_id: string;
  model_name: string;
  workload_name: string;
  n_rows: number;
  primary_metric_name: string;
  primary_metric_value: number;
  throughput_tps: number;
  latency_p50_ms: number;
  errors: number;
  started_at: string;
  // #521: set by loadCells only for an unscored cell (n_rows <= 0)
  unavailable_reason?: string;
}

const MATRIX_DIFF_VALUED_FLAGS = new Set(["--db", "--models", "--workloads", "--format"]);
const MATRIX_DIFF_BOOLEAN_FLAGS = new Set(["--all-runs"]);

function readMatrixDiffFlag(
  argv: string[],
  index: number,
): { name: string; value: string | true; next: number } {
  const tok = argv[index] ?? "";
  if (!tok.startsWith("--")) {
    throw new Error(`unexpected argument '${tok}'`);
  }
  const eq = tok.indexOf("=");
  const name = eq === -1 ? tok : tok.slice(0, eq);
  const valued = MATRIX_DIFF_VALUED_FLAGS.has(name);
  if (!valued && !MATRIX_DIFF_BOOLEAN_FLAGS.has(name)) {
    throw new Error(`unknown flag '${tok}'`);
  }
  if (!valued) {
    if (eq !== -1) {
      throw new Error(`${name} takes no value`);
    }
    return { name, value: true, next: index + 1 };
  }
  // An inline value may legitimately start with "--"; only the separate-token
  // form reads a leading "--" as "the value was never given".
  if (eq === -1) {
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new Error(`missing value for ${name}`);
    }
    return { name, value, next: index + 2 };
  }
  const inline = tok.slice(eq + 1);
  if (inline === "") {
    throw new Error(`missing value for ${name}`);
  }
  return { name, value: inline, next: index + 1 };
}

function parseMatrixDiffFlags(argv: string[]): Map<string, string | true> {
  const flags = new Map<string, string | true>();
  let i = 0;
  while (i < argv.length) {
    const { name, value, next } = readMatrixDiffFlag(argv, i);
    if (flags.has(name)) {
      throw new Error(`${name} given more than once`);
    }
    flags.set(name, value);
    i = next;
  }
  return flags;
}

function matrixDiffStringFlag(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function parseArgs(argv: string[]): DiffArgs {
  const flags = parseMatrixDiffFlags(argv);
  const db = matrixDiffStringFlag(flags, "--db") ?? "packages/eval/results/matrix.db";
  const modelsRaw = matrixDiffStringFlag(flags, "--models");
  const workloadsRaw = matrixDiffStringFlag(flags, "--workloads");
  const formatRaw = matrixDiffStringFlag(flags, "--format") ?? "md";
  if (formatRaw !== "md" && formatRaw !== "csv" && formatRaw !== "json") {
    throw new Error(`--format must be md|csv|json, got: ${formatRaw}`);
  }
  const models = modelsRaw
    ? modelsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const workloads = workloadsRaw
    ? workloadsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  return {
    db,
    ...(models !== undefined ? { models } : {}),
    ...(workloads !== undefined ? { workloads } : {}),
    format: formatRaw,
    allRuns: flags.has("--all-runs"),
  };
}

// #521: per_class_metrics_json is read to explain an unscored cell; it stays a
// query column and never reaches Cell.
function toDiffCell(row: Cell & { per_class_metrics_json: string }): Cell {
  const { per_class_metrics_json, ...cell } = row;
  const reason = unscoredCellReason({
    n_rows: row.n_rows,
    per_class_metrics_json,
  });
  return { ...cell, ...(reason !== null ? { unavailable_reason: reason } : {}) };
}

export function loadCells(
  db: Database,
  args: Pick<DiffArgs, "models" | "workloads" | "allRuns">,
): Cell[] {
  let sql = `SELECT run_id, model_name, workload_name, n_rows, primary_metric_name,
                    primary_metric_value, throughput_tps, latency_p50_ms, errors, started_at,
                    per_class_metrics_json
             FROM matrix_runs`;
  const conditions: string[] = [];
  const params: SQLQueryBindings[] = [];
  if (args.models && args.models.length > 0) {
    conditions.push(`model_name IN (${args.models.map(() => "?").join(",")})`);
    params.push(...args.models);
  }
  if (args.workloads && args.workloads.length > 0) {
    conditions.push(`workload_name IN (${args.workloads.map(() => "?").join(",")})`);
    params.push(...args.workloads);
  }
  if (conditions.length > 0) sql += " WHERE " + conditions.join(" AND ");
  sql += " ORDER BY started_at DESC";
  const all = (db.query(sql).all(...params) as (Cell & { per_class_metrics_json: string })[]).map(
    toDiffCell,
  );

  if (args.allRuns) return all;

  // Latest run per (model, workload). Since we ORDER BY started_at DESC,
  // first occurrence is the latest.
  const seen = new Set<string>();
  const out: Cell[] = [];
  for (const cell of all) {
    const key = `${cell.model_name}\t${cell.workload_name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cell);
  }
  return out;
}

function fmt(n: number, digits: number): string {
  return Number.isFinite(n) ? n.toFixed(digits) : String(n);
}

function csvField(value: string): string {
  if (/[,"\n\r]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export interface MetricComparison {
  verdict: "improved" | "regressed" | "unchanged" | "unavailable";
  delta: number | null;
  reason: string | null;
}

export function compareMetric(
  baseline: MetricValue,
  candidate: MetricValue,
  opts: { higherIsBetter: boolean; tolerance?: number },
): MetricComparison {
  if (baseline.status === "unavailable" || candidate.status === "unavailable") {
    const reasons: string[] = [];
    if (baseline.status === "unavailable") reasons.push(`baseline: ${baseline.reason}`);
    if (candidate.status === "unavailable") reasons.push(`candidate: ${candidate.reason}`);
    return { verdict: "unavailable", delta: null, reason: reasons.join("; ") };
  }
  const delta = candidate.value - baseline.value;
  if (Math.abs(delta) <= (opts.tolerance ?? 0)) {
    return { verdict: "unchanged", delta, reason: null };
  }
  const improved = opts.higherIsBetter ? delta > 0 : delta < 0;
  return { verdict: improved ? "improved" : "regressed", delta, reason: null };
}

export function formatMetric(metric: MetricValue, digits: number): string {
  if (metric.status === "unavailable") return "unavailable";
  return fmt(metric.value, digits);
}

// #521: unscored cells render "unavailable" after the scored rows of their
// workload and are listed with their reason after the table.
export function renderMd(cells: Cell[]): string {
  const sorted = [...cells].sort((a, b) => {
    const wl = a.workload_name.localeCompare(b.workload_name);
    if (wl !== 0) return wl;
    const aScored = a.n_rows > 0;
    const bScored = b.n_rows > 0;
    // Scored cells first within a workload.
    if (aScored !== bScored) return aScored ? -1 : 1;
    // Both scored: descending primary_metric_value.
    if (aScored && bScored) {
      const mv = b.primary_metric_value - a.primary_metric_value;
      if (mv !== 0) return mv;
    }
    // Both unscored (or tied): model_name asc.
    return a.model_name.localeCompare(b.model_name);
  });
  const lines = [
    "| Workload | Model | n | Metric | Value | tps | p50_ms | err |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const c of sorted) {
    const isUnscored = c.n_rows <= 0;
    lines.push(
      `| ${[
        mdCell(c.workload_name),
        mdCell(c.model_name),
        String(c.n_rows),
        mdCell(c.primary_metric_name),
        isUnscored ? "unavailable" : fmt(c.primary_metric_value, 4),
        isUnscored ? "unavailable" : fmt(c.throughput_tps, 2),
        isUnscored ? "unavailable" : fmt(c.latency_p50_ms, 0),
        String(c.errors),
      ].join(" | ")} |`,
    );
  }
  const unscored = sorted.filter((c) => c.n_rows <= 0);
  if (unscored.length > 0) {
    lines.push("", "Unavailable cells:");
    for (const c of unscored) {
      lines.push(
        `- ${mdCell(c.model_name)} / ${mdCell(c.workload_name)}: ${mdCell(c.unavailable_reason ?? "no rows scored")}`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

// #521: cells with n_rows <= 0 render "unavailable" for value/tps/p50_ms.
export function renderCsv(cells: Cell[]): string {
  const header = "workload,model,n,metric,value,tps,p50_ms,errors,run_id,started_at";
  const rows = cells.map((c) => {
    const isUnscored = c.n_rows <= 0;
    return [
      c.workload_name,
      c.model_name,
      String(c.n_rows),
      c.primary_metric_name,
      isUnscored ? "unavailable" : fmt(c.primary_metric_value, 4),
      isUnscored ? "unavailable" : fmt(c.throughput_tps, 2),
      isUnscored ? "unavailable" : fmt(c.latency_p50_ms, 0),
      String(c.errors),
      c.run_id,
      c.started_at,
    ]
      .map(csvField)
      .join(",");
  });
  return [header, ...rows].join("\n") + "\n";
}

export function renderJson(cells: Cell[]): string {
  return JSON.stringify(cells, null, 2) + "\n";
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let args: DiffArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`diff: ${(err as Error).message}\n`);
    return 1;
  }
  if (!existsSync(args.db)) {
    process.stderr.write(`diff: db not found at ${args.db}\n`);
    return 1;
  }
  const db = new Database(args.db, { readonly: true });
  try {
    const cells = loadCells(db, args);
    if (cells.length === 0) {
      process.stderr.write("diff: no cells matched the filter\n");
      return 2;
    }
    const out =
      args.format === "csv"
        ? renderCsv(cells)
        : args.format === "json"
          ? renderJson(cells)
          : renderMd(cells);
    process.stdout.write(out);
    return 0;
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  process.exit(main());
}
