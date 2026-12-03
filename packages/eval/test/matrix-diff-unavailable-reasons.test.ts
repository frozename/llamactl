import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Cell, loadCells, main, renderCsv, renderMd } from "../src/matrix/diff.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

// #521: a stored error with a pipe, CR/LF breaks and a backslash must stay on
// one Markdown line in the "Unavailable cells:" block.
const MULTILINE_ERROR = "a|b\r\n  c\nd\\e";

const BOOT =
  "model boot failed: model gufo-arm: engine gufo is not managed by eval and is not reachable at 127.0.0.1:1; run the server externally";

let tmp: string;
let dbPath: string;

function makeCell(row: Partial<Cell> & Pick<Cell, "model_name" | "workload_name">): Cell {
  const { model_name, workload_name, ...rest } = row;
  return {
    run_id: "run-escape",
    model_name,
    workload_name,
    n_rows: 10,
    primary_metric_name: "mean_accuracy",
    primary_metric_value: 0.75,
    throughput_tps: 25,
    latency_p50_ms: 100,
    errors: 0,
    started_at: "2026-05-19T00:00:00Z",
    ...rest,
  };
}

function seedDb(path: string): void {
  const db = new Database(path);
  db.run(`
    CREATE TABLE matrix_runs (
      run_id TEXT NOT NULL,
      runner_version INTEGER NOT NULL DEFAULT 0,
      model_name TEXT NOT NULL,
      workload_name TEXT NOT NULL,
      model_spec_json TEXT NOT NULL,
      n_rows INTEGER NOT NULL,
      primary_metric_name TEXT NOT NULL,
      primary_metric_value REAL NOT NULL,
      per_class_metrics_json TEXT NOT NULL,
      latency_p50_ms REAL NOT NULL,
      latency_p95_ms REAL NOT NULL,
      throughput_tps REAL NOT NULL,
      errors INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      host_machine TEXT NOT NULL,
      PRIMARY KEY (run_id, model_name, workload_name)
    );
  `);
  const ins = db.prepare(`
    INSERT INTO matrix_runs (
      run_id,
      runner_version,
      model_name,
      workload_name,
      model_spec_json,
      n_rows,
      primary_metric_name,
      primary_metric_value,
      per_class_metrics_json,
      latency_p50_ms,
      latency_p95_ms,
      throughput_tps,
      errors,
      started_at,
      finished_at,
      host_machine
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  ins.run(
    "run-1",
    0,
    "mlx-4bit",
    "tool-call",
    "{}",
    50,
    "mean_exact_match",
    0.5,
    "{}",
    500,
    0,
    30,
    0,
    "2026-05-19T00:00:00Z",
    "2026-05-19T00:00:00Z",
    "test",
  );
  ins.run(
    "run-2",
    0,
    "gufo-arm",
    "tool-call",
    "{}",
    0,
    "mean_exact_match",
    0,
    JSON.stringify({ error: BOOT }),
    0,
    0,
    0,
    1,
    "2026-05-19T01:00:00Z",
    "2026-05-19T01:00:00Z",
    "test",
  );
  ins.run(
    "run-3",
    0,
    "mlx-4bit",
    "memory-recall",
    "{}",
    0,
    "mean_exact_match",
    -1,
    '{"error":"corpus_load_failed"}',
    0,
    0,
    0,
    0,
    "2026-05-19T02:00:00Z",
    "2026-05-19T02:00:00Z",
    "test",
  );
  ins.run(
    "run-4",
    0,
    "pipe|arm",
    "memory-recall",
    "{}",
    0,
    "mean_exact_match",
    0,
    "not json",
    0,
    0,
    0,
    0,
    "2026-05-19T03:00:00Z",
    "2026-05-19T03:00:00Z",
    "test",
  );
  ins.run(
    "run-5",
    0,
    "zz-crlf",
    "tool-call",
    "{}",
    0,
    "mean_exact_match",
    0,
    JSON.stringify({ error: MULTILINE_ERROR }),
    0,
    0,
    0,
    0,
    "2026-05-19T04:00:00Z",
    "2026-05-19T04:00:00Z",
    "test",
  );
  db.close();
}

function loadSeededCells(): Cell[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return loadCells(db, { allRuns: false });
  } finally {
    db.close();
  }
}

function findCell(cells: Cell[], modelName: string, workloadName: string): Cell {
  const cell = cells.find(
    (candidate) => candidate.model_name === modelName && candidate.workload_name === workloadName,
  );
  expect(cell).toBeDefined();
  return cell!;
}

function cellField(cell: Cell, key: string): unknown {
  return (cell as unknown as Record<string, unknown>)[key];
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-diff-unavailable-"));
  dbPath = join(tmp, "matrix.db");
  seedDb(dbPath);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("matrix/diff unavailable reasons", () => {
  test("loadCells attaches reasons without leaking per_class_metrics_json", () => {
    const cells = loadSeededCells();
    expect(cells).toHaveLength(5);

    const gufo = findCell(cells, "gufo-arm", "tool-call");
    expect(cellField(gufo, "unavailable_reason")).toBe(`no rows scored (${BOOT})`);

    const corpus = findCell(cells, "mlx-4bit", "memory-recall");
    expect(cellField(corpus, "unavailable_reason")).toBe("no rows scored (corpus_load_failed)");

    const bare = findCell(cells, "pipe|arm", "memory-recall");
    expect(cellField(bare, "unavailable_reason")).toBe("no rows scored");

    const multiline = findCell(cells, "zz-crlf", "tool-call");
    expect(cellField(multiline, "unavailable_reason")).toBe(`no rows scored (${MULTILINE_ERROR})`);

    const scored = findCell(cells, "mlx-4bit", "tool-call");
    expect(Object.hasOwn(scored, "unavailable_reason")).toBe(false);
    for (const cell of cells) {
      expect(Object.hasOwn(cell, "per_class_metrics_json")).toBe(false);
    }
  });

  test("renderMd appends unavailable cell reasons after the table", () => {
    const lines = renderMd(loadSeededCells()).split("\n");

    expect(lines.slice(0, 7)).toEqual([
      "| Workload | Model | n | Metric | Value | tps | p50_ms | err |",
      "|---|---|---|---|---|---|---|---|",
      "| memory-recall | mlx-4bit | 0 | mean_exact_match | unavailable | unavailable | unavailable | 0 |",
      "| memory-recall | pipe\\|arm | 0 | mean_exact_match | unavailable | unavailable | unavailable | 0 |",
      "| tool-call | mlx-4bit | 50 | mean_exact_match | 0.5000 | 30.00 | 500 | 0 |",
      "| tool-call | gufo-arm | 0 | mean_exact_match | unavailable | unavailable | unavailable | 1 |",
      "| tool-call | zz-crlf | 0 | mean_exact_match | unavailable | unavailable | unavailable | 0 |",
    ]);
    expect(lines.slice(7)).toEqual([
      "",
      "Unavailable cells:",
      "- mlx-4bit / memory-recall: no rows scored (corpus_load_failed)",
      "- pipe\\|arm / memory-recall: no rows scored",
      `- gufo-arm / tool-call: no rows scored (${BOOT})`,
      "- zz-crlf / tool-call: no rows scored (a\\|b c d\\\\e)",
      "",
    ]);
  });

  test("renderMd omits the unavailable block when every cell scored", () => {
    const scored = findCell(loadSeededCells(), "mlx-4bit", "tool-call");
    const md = renderMd([scored]);

    expect(md).not.toContain("Unavailable cells:");
    const nonEmptyLines = md.split("\n").filter((line) => line.length > 0);
    expect(nonEmptyLines.at(-1)?.startsWith("| tool-call | mlx-4bit |")).toBe(true);
    expect(md.endsWith("|\n")).toBe(true);
  });

  test("renderMd derives the bare reason for a hand-built unscored cell", () => {
    const md = renderMd([makeCell({ model_name: "m", workload_name: "w", n_rows: 0 })]);

    expect(md).toContain("- m / w: no rows scored");
  });

  test("main --format json carries unavailable_reason only on unscored cells", () => {
    let stdoutBuf = "";
    const stdoutSp = spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdoutBuf += String(chunk);
      return true;
    });
    try {
      const exit = main(["--db", dbPath, "--format", "json"]);
      expect(exit).toBe(0);
    } finally {
      (stdoutSp as { mockRestore: () => void }).mockRestore();
    }

    const parsed = JSON.parse(stdoutBuf) as Record<string, unknown>[];
    const gufo = parsed.find(
      (entry) => entry["model_name"] === "gufo-arm" && entry["workload_name"] === "tool-call",
    );
    expect(gufo?.["unavailable_reason"]).toBe(`no rows scored (${BOOT})`);

    const scored = parsed.find(
      (entry) => entry["model_name"] === "mlx-4bit" && entry["workload_name"] === "tool-call",
    );
    expect(scored).toBeDefined();
    expect(Object.hasOwn(scored ?? {}, "unavailable_reason")).toBe(false);
  });

  test("guard: CSV unchanged", () => {
    const csv = renderCsv(loadSeededCells());

    expect(csv.split("\n")[0]).toBe(
      "workload,model,n,metric,value,tps,p50_ms,errors,run_id,started_at",
    );
    for (const line of csv.split("\n")) {
      expect(line).not.toContain("no rows scored");
    }
  });
});
