import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { EvalProvenance } from "../../src/matrix/types.js";

import { insertPerfRun } from "../../src/matrix/store.js";
import { defaultPerfDbPath, perfDiffMain } from "../../src/perf/diff.js";
import { okMetric } from "../../src/perf/normalise.js";
import { mkdirSync, mkdtempSync, rmSync } from "../../src/safe-fs.js";

let tmp: string;
let db: string;
let ok: string[];
let stdoutBuf: string;
let stderrBuf: string;
let restoreStdout: () => void;
let restoreStderr: () => void;

interface RunResult {
  exitCode: number;
  stderr: string;
  stdout: string;
}

function provenance(): EvalProvenance {
  return {
    engine: "llamacpp",
    engine_version: "1.0.0",
    engine_commit: "c".repeat(40),
    binary_sha256: "b".repeat(64),
    gguf_sha256: "g".repeat(64),
    hf_revision: "h".repeat(40),
    quant: "Q4_K_M",
    ctx: 32768,
    flags: ["--ctx-size", "32768"],
    host: "h",
  };
}

function seed(path: string): void {
  const database = new Database(path);
  try {
    for (const [runId, value] of [
      ["base", 10],
      ["cand", 9.5],
    ] as const) {
      insertPerfRun(database, {
        run_id: runId,
        model_name: "m",
        suite_name: "perf",
        metric_name: "decode_tps",
        metric: okMetric(value),
        provenance: provenance(),
        started_at: "2026-11-01T00:00:00Z",
        host_machine: "h",
      });
    }
  } finally {
    database.close();
  }
}

async function runDiff(argv: string[]): Promise<RunResult> {
  const exitCode = await Promise.resolve(perfDiffMain(argv, { DEV_STORAGE: tmp }));
  return { exitCode, stderr: stderrBuf, stdout: stdoutBuf };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-perf-diff-argv-"));
  db = join(tmp, "perf.sqlite");
  seed(db);
  ok = ["--db", db, "--base", "base", "--candidate", "cand"];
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
  try {
    restoreStdout();
    restoreStderr();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

describe("perf/diff argv parsing", () => {
  test("A1 unknown flag exits 1 with the exact error", async () => {
    const result = await runDiff([...ok, "--tolerence", "0.5"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("perf-diff: unknown flag '--tolerence'\n");
    expect(result.stdout).toBe("");
  });

  test("A2 stray positional argument exits 1 with the exact error", async () => {
    const result = await runDiff([...ok, "extra"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("perf-diff: unexpected argument 'extra'\n");
    expect(result.stdout).toBe("");
  });

  test("A3 trailing valueless --tolerance exits 1 with the exact error", async () => {
    const result = await runDiff([...ok, "--tolerance"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("perf-diff: missing value for --tolerance\n");
    expect(result.stdout).toBe("");
  });

  test("A4 trailing valueless --db never falls back to the default store", async () => {
    const defaultDb = defaultPerfDbPath({ DEV_STORAGE: tmp });
    mkdirSync(dirname(defaultDb), { recursive: true });
    seed(defaultDb);

    const result = await runDiff(["--base", "base", "--candidate", "cand", "--db"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("perf-diff: missing value for --db\n");
    expect(result.stdout).toBe("");
  });

  test("A5 a flag where a value belongs is not consumed as that value", async () => {
    const result = await runDiff(["--db", db, "--base", "--candidate", "cand"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("perf-diff: missing value for --base\n");
    expect(result.stdout).toBe("");
  });

  test("A6 empty inline --model value exits 1 with the exact error", async () => {
    const result = await runDiff([...ok, "--model="]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("perf-diff: missing value for --model\n");
    expect(result.stdout).toBe("");
  });

  test("A7 repeated --tolerance exits 1 with the exact error", async () => {
    const result = await runDiff([...ok, "--tolerance", "0.5", "--tolerance", "0"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("perf-diff: --tolerance given more than once\n");
    expect(result.stdout).toBe("");
  });

  test("A8 inline --tolerance=value is honoured", async () => {
    const result = await runDiff([...ok, "--tolerance=0.1"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("| perf | decode_tps | 10.00 | 9.50 | -0.50 | unchanged |");
  });

  test("A9 inline --format=json is honoured", async () => {
    const result = await runDiff([...ok, "--format=json"]);

    expect(() => JSON.parse(result.stdout) as unknown).not.toThrow();
    const parsed = JSON.parse(result.stdout) as { baseline?: unknown };
    expect(parsed.baseline).toBe("base");
  });

  // guard
  test("G1 valid flags in a shuffled order still diff the seeded runs", async () => {
    const result = await runDiff(["--candidate", "cand", "--db", db, "--base", "base"]);

    expect(result.exitCode).toBe(3);
    expect(result.stdout).toContain("regressed");
  });

  // guard
  test("G2 a single-dash negative tolerance is a value and keeps the numeric refusal", async () => {
    const result = await runDiff([...ok, "--tolerance", "-1"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("perf-diff: --tolerance must be a finite number >= 0\n");
  });

  // guard
  test("G3 empty argv keeps the required-run refusal", async () => {
    const result = await runDiff([]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("perf-diff: --base and --candidate are required\n");
  });

  // guard
  test("G4 help as a flag value remains a run id", async () => {
    const result = await runDiff(["--base", "help", "--candidate", "cand", "--db", db]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).not.toContain("unknown flag");
    expect(result.stderr).not.toContain("missing value");
  });
});
