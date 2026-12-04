/** #521: why a matrix cell is unavailable. null when n_rows > 0; otherwise "no rows scored", or
 *  "no rows scored (<error>)" when per_class_metrics_json is a JSON object with a non-empty string
 *  `error`. Must stay byte-identical to cellUnavailableReason in ./report.ts (parity test:
 *  matrix-cell-unavailable-reason-parity.test.ts). Kept import-free so diff.ts can use it without
 *  the report -> perf/diff -> matrix/diff cycle. */
export function unscoredCellReason(cell: {
  n_rows: number;
  per_class_metrics_json: string;
}): string | null {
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
