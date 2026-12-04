import { describe, expect, test } from "bun:test";

import type { CellRow } from "../src/matrix/types.js";

import { renderCsvReport, renderMarkdownReport } from "../src/matrix/report.js";

const BOOT_ERROR_UNQUOTED =
  "model boot failed: model model-b: engine gufo is not managed by eval and is not reachable at 127.0.0.1:1; run the server externally";

function makeCell(
  row: Partial<CellRow> & Pick<CellRow, "model_name" | "workload_name" | "finished_at">,
): CellRow {
  return {
    run_id: "run-1",
    runner_version: 1,
    model_spec_json: "{}",
    n_rows: 5,
    primary_metric_name: "accuracy",
    primary_metric_value: 0.5,
    per_class_metrics_json: "{}",
    latency_p50_ms: 100,
    latency_p95_ms: 200,
    throughput_tps: 10,
    errors: 0,
    started_at: "2026-05-17T00:00:00.000Z",
    host_machine: "host-a",
    ...row,
  };
}

function scoredCell(
  modelName: string,
  workloadName: string,
  value: number,
  finishedAt: string,
): CellRow {
  return makeCell({
    model_name: modelName,
    workload_name: workloadName,
    primary_metric_value: value,
    finished_at: finishedAt,
  });
}

function bootErrorCell(
  modelName: string,
  workloadName: string,
  errorText: string,
  finishedAt: string,
): CellRow {
  return makeCell({
    model_name: modelName,
    workload_name: workloadName,
    n_rows: 0,
    primary_metric_value: 0,
    per_class_metrics_json: JSON.stringify({ error: errorText }),
    latency_p50_ms: 0,
    latency_p95_ms: 0,
    throughput_tps: 0,
    errors: 1,
    finished_at: finishedAt,
  });
}

function corpusFailedCell(modelName: string, workloadName: string, finishedAt: string): CellRow {
  return makeCell({
    model_name: modelName,
    workload_name: workloadName,
    n_rows: 0,
    primary_metric_value: -1,
    per_class_metrics_json: JSON.stringify({ error: "corpus_load_failed" }),
    latency_p50_ms: 0,
    latency_p95_ms: 0,
    throughput_tps: 0,
    errors: 0,
    finished_at: finishedAt,
  });
}

function mixedGrid(): CellRow[] {
  return [
    { ...scoredCell("model-a", "workload-a", 0.75, "2026-05-17T00:01:00.000Z"), n_rows: 4 },
    bootErrorCell("model-b", "workload-a", BOOT_ERROR_UNQUOTED, "2026-05-17T00:02:00.000Z"),
    corpusFailedCell("model-c", "workload-a", "2026-05-17T00:03:00.000Z"),
  ];
}

describe("#521 matrix csv unavailable reason", () => {
  test("(a) emits one unquoted unavailable_reason row per unscored cell", () => {
    const lines = renderCsvReport(mixedGrid()).split("\n");

    expect(lines).toContain(
      `unavailable_reason,model-b,workload-a,no rows scored (${BOOT_ERROR_UNQUOTED})`,
    );
    expect(lines).toContain(
      "unavailable_reason,model-c,workload-a,no rows scored (corpus_load_failed)",
    );
    expect(lines.some((line) => line.startsWith("unavailable_reason,model-a,"))).toBe(false);
  });

  test("(b1) quotes an unavailable_reason containing a comma", () => {
    const lines = renderCsvReport([
      bootErrorCell(
        "model-q",
        "workload-a",
        "model boot failed: model model-q: port 1, host 127.0.0.1 unreachable",
        "2026-05-17T00:01:00.000Z",
      ),
    ]).split("\n");

    expect(lines).toContain(
      'unavailable_reason,model-q,workload-a,"no rows scored (model boot failed: model model-q: port 1, host 127.0.0.1 unreachable)"',
    );
  });

  test("(b2) doubles quotes inside an unavailable_reason", () => {
    const lines = renderCsvReport([
      bootErrorCell(
        "model-r",
        "workload-a",
        'model boot failed: bad "flag"',
        "2026-05-17T00:01:00.000Z",
      ),
    ]).split("\n");

    expect(lines).toContain(
      'unavailable_reason,model-r,workload-a,"no rows scored (model boot failed: bad ""flag"")"',
    );
  });

  test("(c) emits unavailable_reason rows after the errors rows", () => {
    const lines = renderCsvReport(mixedGrid()).split("\n");
    const firstUnavailable = lines.findIndex((line) => line.startsWith("unavailable_reason,"));
    let lastErrors = -1;
    for (const [index, line] of lines.entries()) {
      if (line.startsWith("errors,")) lastErrors = index;
    }

    expect(firstUnavailable).toBeGreaterThanOrEqual(0);
    expect(firstUnavailable).toBeGreaterThan(lastErrors);
  });

  test("(d) uses only the latest cell for each model and workload", () => {
    const lines = renderCsvReport([
      scoredCell("model-x", "workload-y", 0.75, "2026-05-17T00:01:00.000Z"),
      bootErrorCell(
        "model-x",
        "workload-y",
        "model boot failed: later boot failure",
        "2026-05-17T00:02:00.000Z",
      ),
      bootErrorCell(
        "model-z",
        "workload-y",
        "model boot failed: earlier boot failure",
        "2026-05-17T00:01:00.000Z",
      ),
      scoredCell("model-z", "workload-y", 0.8, "2026-05-17T00:02:00.000Z"),
    ]).split("\n");

    expect(
      lines.filter((line) => line.startsWith("unavailable_reason,model-x,workload-y,")),
    ).toHaveLength(1);
    expect(lines.some((line) => line.startsWith("unavailable_reason,model-z,"))).toBe(false);
  });

  test("(e) uses the same reason as the markdown report", () => {
    const cells = mixedGrid();
    const md = renderMarkdownReport(cells);
    const lines = renderCsvReport(cells).split("\n");

    expect(md).toContain("- model-c / workload-a: no rows scored (corpus_load_failed)");
    expect(
      lines.some(
        (line) =>
          line.startsWith("unavailable_reason,model-c,workload-a,") &&
          line.endsWith(",no rows scored (corpus_load_failed)"),
      ),
    ).toBe(true);
  });

  test("(f) all-scored grids keep the five existing sections and no unavailable token", () => {
    const cells = [
      scoredCell("model-a", "workload-a", 0.75, "2026-05-17T00:01:00.000Z"),
      scoredCell("model-a", "workload-b", 0.7, "2026-05-17T00:02:00.000Z"),
      scoredCell("model-b", "workload-a", 0.65, "2026-05-17T00:03:00.000Z"),
      scoredCell("model-b", "workload-b", 0.6, "2026-05-17T00:04:00.000Z"),
    ];
    const csv = renderCsvReport(cells);
    const lines = csv.split("\n");

    expect(csv).not.toContain("unavailable_reason");
    expect(csv).not.toContain("unavailable");
    expect(lines).toHaveLength(21);
    for (const section of [
      "primary_metric",
      "latency_p50_ms",
      "latency_p95_ms",
      "throughput_tps",
      "errors",
    ]) {
      expect(lines.filter((line) => line.startsWith(`${section},`))).toHaveLength(4);
    }
  });

  test("(g) runId filtering excludes unavailable rows from other runs", () => {
    const cells = [
      makeCell({
        run_id: "run-1",
        model_name: "model-run-1",
        workload_name: "workload-a",
        n_rows: 0,
        primary_metric_value: -1,
        per_class_metrics_json: JSON.stringify({ error: "corpus_load_failed" }),
        finished_at: "2026-05-17T00:01:00.000Z",
      }),
      {
        ...scoredCell("model-run-2", "workload-a", 0.75, "2026-05-17T00:02:00.000Z"),
        run_id: "run-2",
      },
    ];
    const lines = renderCsvReport(cells, { runId: "run-2" }).split("\n");

    expect(lines.some((line) => line.startsWith("unavailable_reason,model-run-1,"))).toBe(false);
  });
});
