import type { MatrixProvenanceRow } from "./store.js";
import type { CellRow, EvalProvenance } from "./types.js";

import { PERF_PROVENANCE_DIFF_FIELDS } from "../perf/diff.js";
import { mdCell } from "./md-cell.js";

export interface ReportOpts {
  runId?: string;
  provenance?: readonly MatrixProvenanceRow[];
}

type Section = "primary_metric" | "latency_p50_ms" | "latency_p95_ms" | "throughput_tps" | "errors";

/** #521: returns null when n_rows > 0, otherwise "no rows scored" or
 *  "no rows scored (<error>)" when per_class_metrics_json carries an error. */
export function cellUnavailableReason(
  cell: Pick<CellRow, "n_rows" | "per_class_metrics_json">,
): string | null {
  // #521: n_rows is never coerced to 0 — when it is 0, the cell is unscored.
  if (cell.n_rows > 0) return null;
  try {
    const parsed: unknown = JSON.parse(cell.per_class_metrics_json);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const error = (parsed as Record<string, unknown>)["error"];
      if (typeof error === "string" && error !== "") return `no rows scored (${error})`;
    }
  } catch {
    /* ignore parse errors */
  }
  return "no rows scored";
}

function cellKey(model: string, workload: string): string {
  return `${model}\u0000${workload}`;
}

function filteredCells(cells: CellRow[], opts: ReportOpts): CellRow[] {
  return opts.runId ? cells.filter((cell) => cell.run_id === opts.runId) : cells;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function latestCellByModelWorkload(cells: CellRow[]): Map<string, CellRow> {
  const map = new Map<string, CellRow>();
  for (const cell of cells) {
    const key = cellKey(cell.model_name, cell.workload_name);
    const existing = map.get(key);
    if (!existing || existing.finished_at < cell.finished_at) {
      map.set(key, cell);
    }
  }
  return map;
}

function fmtMetric(value: number): string {
  return value.toFixed(4);
}

function fmtMs(value: number): string {
  return value.toFixed(0);
}

function fmtTps(value: number): string {
  return value.toFixed(2);
}

function csvField(value: string): string {
  if (/[,"\n\r]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

// #521: unscored cells render as "unavailable" for measured fields.
function pivotValue(section: Section, cell?: CellRow): string {
  if (!cell) return "";
  const reason = cellUnavailableReason(cell);
  if (reason !== null) return section === "errors" ? String(cell.errors) : "unavailable";
  switch (section) {
    case "primary_metric":
      return fmtMetric(cell.primary_metric_value);
    case "latency_p50_ms":
      return fmtMs(cell.latency_p50_ms);
    case "latency_p95_ms":
      return fmtMs(cell.latency_p95_ms);
    case "throughput_tps":
      return fmtTps(cell.throughput_tps);
    case "errors":
      return String(cell.errors);
  }
}

function buildGrid(cells: CellRow[]): {
  models: string[];
  workloads: string[];
  lookup: Map<string, CellRow>;
} {
  const models = uniqueSorted(cells.map((cell) => cell.model_name));
  const workloads = uniqueSorted(cells.map((cell) => cell.workload_name));
  return { models, workloads, lookup: latestCellByModelWorkload(cells) };
}

function getPrimaryMetricName(cells: CellRow[]): string {
  const names = uniqueSorted(cells.map((cell) => cell.primary_metric_name));
  return names.length === 1 ? (names[0] ?? "mixed") : "mixed";
}

// #521: returns a string for a provenance field value.
const NOT_RECORD_REASON = "not recorded";
const ALIAS_MARKER = "(all)";
function provenanceValue(p: EvalProvenance, field: string): string {
  const value = (p as unknown as Record<string, unknown>)[field];
  if (value === null || value === undefined) {
    const reason = (p.unavailable as Record<string, string> | undefined)?.[field];
    return reason !== undefined && reason.trim() !== ""
      ? `unavailable (${reason})`
      : `unavailable (${NOT_RECORD_REASON})`;
  }
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.length === 0 ? "(none)" : value.join(" ");
  return value as string;
}

// #521: render the provenance section from recorded rows, appended after winner.
function renderProvenanceSection(
  cells: CellRow[],
  rows: readonly MatrixProvenanceRow[],
  runId: string | undefined,
): string[] {
  const filtered = runId ? rows.filter((r) => r.run_id === runId) : rows;
  const sorted = [...filtered].sort((a, b) =>
    a.run_id === b.run_id
      ? a.model_name.localeCompare(b.model_name)
      : a.run_id.localeCompare(b.run_id),
  );
  const lines: string[] = ["## Provenance", ""];
  lines.push("| Run | Model | Field | Value |", "| -- | -- | -- | -- |");
  for (const row of sorted) {
    for (const field of PERF_PROVENANCE_DIFF_FIELDS) {
      lines.push(
        `| ${mdCell(row.run_id)} | ${mdCell(row.model_name)} | ${field} | ${mdCell(provenanceValue(row.provenance, field))} |`,
      );
    }
  }
  // Emit (all) rows for models in cells with no provenance row.
  const cellModels = new Set(cells.map((c) => `${c.run_id}\u0000${c.model_name}`));
  const seen = new Set<string>();
  for (const row of sorted) {
    seen.add(`${row.run_id}\u0000${row.model_name}`);
  }
  for (const key of cellModels) {
    if (!seen.has(key)) {
      const parts = key.split("\u0000");
      const rId = parts[0];
      const mName = parts[1];
      if (rId !== undefined && mName !== undefined) {
        lines.push(
          `| ${mdCell(rId)} | ${mdCell(mName)} | ${ALIAS_MARKER} | unavailable (${NOT_RECORD_REASON}) |`,
        );
      }
    }
  }
  lines.push("");
  return lines;
}

// #521: list each unscored cell with its reason; empty when every cell scored.
function renderUnavailableList(lookup: Map<string, CellRow>): string[] {
  const lines: string[] = [];
  for (const cell of lookup.values()) {
    const reason = cellUnavailableReason(cell);
    if (reason === null) continue;
    lines.push(`- ${mdCell(cell.model_name)} / ${mdCell(cell.workload_name)}: ${mdCell(reason)}\n`);
  }
  return lines.length > 0 ? ["## Unavailable cells", "", ...lines, ""] : [];
}

// #521: skip unscored cells when finding a winner.
function renderWinnerList(workloads: string[], lookup: Map<string, CellRow>): string {
  const lines = workloads.map((workload) => {
    let winner: CellRow | undefined;
    for (const cell of lookup.values()) {
      if (cell.workload_name !== workload) continue;
      if (cellUnavailableReason(cell) !== null) continue;
      if (
        !winner ||
        cell.primary_metric_value > winner.primary_metric_value ||
        (cell.primary_metric_value === winner.primary_metric_value &&
          cell.finished_at > winner.finished_at)
      ) {
        winner = cell;
      }
    }
    if (!winner) {
      const hasCells = [...lookup.values()].some((cell) => cell.workload_name === workload);
      if (hasCells) return `- ${mdCell(workload)}: unavailable (no cell scored any rows)`;
      return `- ${workload}: -`;
    }
    return `- ${mdCell(workload)}: **${mdCell(winner.model_name)}** (${mdCell(fmtMetric(winner.primary_metric_value))})`;
  });
  return ["## Per-workload winner", "", ...lines, ""].join("\n");
}

export function renderMarkdownReport(cells: CellRow[], opts: ReportOpts = {}): string {
  const filtered = filteredCells(cells, opts);
  const { models, workloads, lookup } = buildGrid(filtered);
  const primaryMetricName = getPrimaryMetricName(filtered);
  const sectionRows = (section: Section, mapper: (cell?: CellRow) => string): string[] =>
    models.map((model) => {
      const values = workloads.map((workload) => {
        const mapped = mapper(lookup.get(cellKey(model, workload)));
        return mdCell(mapped === "" ? "-" : mapped);
      });
      return `| ${[mdCell(model), ...values].join(" | ")} |`;
    });
  const sections: string[] = [
    "# Matrix report",
    "",
    `Run: ${opts.runId ?? "all"}`,
    `Cells: ${String(lookup.size)}`,
    "",
    `## Primary metric (${primaryMetricName})`,
    "",
    `| ${["Model", ...workloads.map(mdCell)].join(" | ")} |`,
    `| ${["--", ...workloads.map(() => "--")].join(" | ")} |`,
    ...sectionRows("primary_metric", (cell) => pivotValue("primary_metric", cell)),
    "",
    `## Latency (p50 / p95, ms)`,
    "",
    `| ${["Model", ...workloads.map(mdCell)].join(" | ")} |`,
    `| ${["--", ...workloads.map(() => "--")].join(" | ")} |`,
    ...models.map((model) => {
      const values = workloads.map((workload) => {
        const cell = lookup.get(cellKey(model, workload));
        if (!cell) return "-";
        const reason = cellUnavailableReason(cell);
        return reason !== null
          ? mdCell("unavailable")
          : mdCell(`${fmtMs(cell.latency_p50_ms)} / ${fmtMs(cell.latency_p95_ms)}`);
      });
      return `| ${[mdCell(model), ...values].join(" | ")} |`;
    }),
    "",
    `## Throughput (tps)`,
    "",
    `| ${["Model", ...workloads.map(mdCell)].join(" | ")} |`,
    `| ${["--", ...workloads.map(() => "--")].join(" | ")} |`,
    ...models.map((model) => {
      const values = workloads.map((workload) => {
        const value = pivotValue("throughput_tps", lookup.get(cellKey(model, workload)));
        return value ? mdCell(value) : "-";
      });
      return `| ${[mdCell(model), ...values].join(" | ")} |`;
    }),
    "",
    `## Errors`,
    "",
    `| ${["Model", ...workloads.map(mdCell)].join(" | ")} |`,
    `| ${["--", ...workloads.map(() => "--")].join(" | ")} |`,
    ...models.map((model) => {
      const values = workloads.map((workload) => {
        const cell = lookup.get(cellKey(model, workload));
        return cell ? mdCell(String(cell.errors)) : "-";
      });
      return `| ${[mdCell(model), ...values].join(" | ")} |`;
    }),
    "",
    ...renderUnavailableList(lookup),
    renderWinnerList(workloads, lookup),
    ...(opts.provenance !== undefined
      ? renderProvenanceSection(filtered, opts.provenance, opts.runId)
      : []),
  ];
  return sections.join("\n");
}

// #521: unscored cells in grid order, as [model, workload, reason] triples.
function csvUnavailableRows(
  models: string[],
  workloads: string[],
  lookup: Map<string, CellRow>,
): [model: string, workload: string, reason: string][] {
  const rows: [model: string, workload: string, reason: string][] = [];
  for (const model of models) {
    for (const workload of workloads) {
      const cell = lookup.get(cellKey(model, workload));
      const reason = cell ? cellUnavailableReason(cell) : null;
      if (reason !== null) rows.push([model, workload, reason]);
    }
  }
  return rows;
}

/**
 * #521: besides the five metric sections, the CSV gives one `unavailable_reason`
 * row per unscored cell, after the errors rows, with the same reason the
 * markdown `## Unavailable cells` line carries.
 */
export function renderCsvReport(cells: CellRow[], opts: ReportOpts = {}): string {
  const filtered = filteredCells(cells, opts);
  const { models, workloads, lookup } = buildGrid(filtered);
  const sections: [Section, (cell?: CellRow) => string][] = [
    [
      "primary_metric",
      (cell): string =>
        cell
          ? cellUnavailableReason(cell) !== null
            ? "unavailable"
            : fmtMetric(cell.primary_metric_value)
          : "",
    ],
    [
      "latency_p50_ms",
      (cell): string =>
        cell
          ? cellUnavailableReason(cell) !== null
            ? "unavailable"
            : fmtMs(cell.latency_p50_ms)
          : "",
    ],
    [
      "latency_p95_ms",
      (cell): string =>
        cell
          ? cellUnavailableReason(cell) !== null
            ? "unavailable"
            : fmtMs(cell.latency_p95_ms)
          : "",
    ],
    [
      "throughput_tps",
      (cell): string =>
        cell
          ? cellUnavailableReason(cell) !== null
            ? "unavailable"
            : fmtTps(cell.throughput_tps)
          : "",
    ],
    ["errors", (cell): string => (cell ? String(cell.errors) : "")],
  ];
  const lines = ["section,model,workload,value"];
  for (const [section, formatter] of sections) {
    for (const model of models) {
      for (const workload of workloads) {
        const cell = lookup.get(cellKey(model, workload));
        lines.push([section, model, workload, formatter(cell)].map(csvField).join(","));
      }
    }
  }
  for (const [model, workload, reason] of csvUnavailableRows(models, workloads, lookup)) {
    lines.push(["unavailable_reason", model, workload, reason].map(csvField).join(","));
  }
  return lines.join("\n");
}
