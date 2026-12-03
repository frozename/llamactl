import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main, parseArgs } from "../src/matrix/diff.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

let tmp: string;
let dbPath: string;
let stdoutBuf: string;
let stderrBuf: string;
let restoreStdout: () => void;
let restoreStderr: () => void;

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
  db.prepare(
    `INSERT INTO matrix_runs VALUES (?, 0, ?, ?, '{}', ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, 'test')`,
  ).run(
    "run-alpha",
    "mlx-4bit",
    "tool-call",
    50,
    "mean_exact_match",
    0.5,
    100,
    500,
    30,
    0,
    "2026-05-19T01:00:00Z",
    "2026-05-19T01:01:00Z",
  );
  db.close();
}

function errorMessage(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function expectParseError(argv: string[], message: string): void {
  expect(errorMessage(() => parseArgs(argv))).toBe(message);
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-diff-strict-flags-"));
  dbPath = join(tmp, "matrix.db");
  seedDb(dbPath);
  stdoutBuf = "";
  stderrBuf = "";
  const stdoutSp = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdoutBuf += String(chunk);
    return true;
  });
  const stderrSp = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderrBuf += String(chunk);
    return true;
  });
  restoreStdout = (): void => {
    (stdoutSp as { mockRestore: () => void }).mockRestore();
  };
  restoreStderr = (): void => {
    (stderrSp as { mockRestore: () => void }).mockRestore();
  };
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  restoreStdout();
  restoreStderr();
});

describe("matrix/diff strict parseArgs refusals", () => {
  test("unknown --model is refused", () => {
    expectParseError(["--model", "a"], "unknown flag '--model'");
  });

  test("unknown --all-run is refused", () => {
    expectParseError(["--all-run"], "unknown flag '--all-run'");
  });

  test("a stray positional argument is refused", () => {
    expectParseError(["stray"], "unexpected argument 'stray'");
  });

  test("a stray positional argument after --db is refused", () => {
    expectParseError(["--db", "/x.db", "stray"], "unexpected argument 'stray'");
  });

  test("--db at the end is missing a value", () => {
    expectParseError(["--db"], "missing value for --db");
  });

  test("--db followed by another flag is missing a value", () => {
    expectParseError(["--db", "--models", "a"], "missing value for --db");
  });

  test("--db with an empty separate value is missing a value", () => {
    expectParseError(["--db", ""], "missing value for --db");
  });

  test("--db with an empty inline value is missing a value", () => {
    expectParseError(["--db="], "missing value for --db");
  });

  test("--models at the end is missing a value", () => {
    expectParseError(["--models"], "missing value for --models");
  });

  test("--workloads followed by another flag is missing a value", () => {
    expectParseError(["--workloads", "--format", "csv"], "missing value for --workloads");
  });

  test("--format is refused more than once", () => {
    expectParseError(["--format", "md", "--format", "json"], "--format given more than once");
  });

  test("--db is refused more than once across separate and inline forms", () => {
    expectParseError(["--db", "/a.db", "--db=/b.db"], "--db given more than once");
  });

  test("--all-runs is refused more than once", () => {
    expectParseError(["--all-runs", "--all-runs"], "--all-runs given more than once");
  });

  test("--all-runs refuses an inline value", () => {
    expectParseError(["--all-runs=yes"], "--all-runs takes no value");
  });
});

describe("matrix/diff strict parseArgs accepted input", () => {
  test("--format=json parses as json", () => {
    expect(parseArgs(["--format=json"]).format).toBe("json");
  });

  test("inline db, models and workloads values parse", () => {
    const args = parseArgs(["--db=/tmp/x.db", "--models=a,b", "--workloads=w1"]);
    expect(args.db).toBe("/tmp/x.db");
    expect(args.models).toEqual(["a", "b"]);
    expect(args.workloads).toEqual(["w1"]);
  });

  test("an inline models value may start with --", () => {
    expect(parseArgs(["--models=--odd"]).models).toEqual(["--odd"]);
  });
});

describe("matrix/diff strict parseArgs regression guards", () => {
  test("--models ',,' still yields an empty model list", () => {
    expect(parseArgs(["--db", "/tmp/x.db", "--models", ",,"]).models).toEqual([]);
  });

  test("no arguments still yields the defaults", () => {
    expect(parseArgs([])).toEqual({
      db: "packages/eval/results/matrix.db",
      format: "md",
      allRuns: false,
    });
  });

  test("--format xml is still refused", () => {
    expectParseError(["--format", "xml"], "--format must be md|csv|json, got: xml");
  });
});

describe("matrix/diff strict main behavior", () => {
  test("unknown --model returns 1 with exact stderr and empty stdout", () => {
    const exit = main(["--db", dbPath, "--model", "x"]);
    expect(exit).toBe(1);
    expect(stderrBuf).toBe("diff: unknown flag '--model'\n");
    expect(stdoutBuf).toBe("");
  });

  test("inline --format=json returns 0 with a JSON array on stdout", () => {
    const exit = main(["--db", dbPath, "--format=json"]);
    expect(exit).toBe(0);
    expect(Array.isArray(parseJsonOrNull(stdoutBuf))).toBe(true);
  });
});
