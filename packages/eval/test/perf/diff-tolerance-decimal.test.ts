import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EvalProvenance } from "../../src/matrix/types.js";

import { insertPerfRun } from "../../src/matrix/store.js";
import { perfDiffMain } from "../../src/perf/diff.js";
import { okMetric } from "../../src/perf/normalise.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";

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

async function expectToleranceRefusal(argv: string[]): Promise<void> {
  const result = await runDiff(argv);

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toBe("perf-diff: --tolerance must be a finite number >= 0\n");
  expect(result.stdout).toBe("");
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-perf-diff-tolerance-decimal-"));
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

describe("perf/diff tolerance decimal spelling", () => {
  test("T1 rejects hexadecimal tolerance spelling", async () => {
    await expectToleranceRefusal([...ok, "--tolerance", "0x10"]);
  });

  test("T2 rejects binary tolerance spelling", async () => {
    await expectToleranceRefusal([...ok, "--tolerance", "0b1"]);
  });

  test("T3 rejects octal tolerance spelling", async () => {
    await expectToleranceRefusal([...ok, "--tolerance", "0o7"]);
  });

  test("T4 rejects exponent tolerance spelling", async () => {
    await expectToleranceRefusal([...ok, "--tolerance", "5e-2"]);
  });

  test("T5 rejects a leading-sign tolerance spelling", async () => {
    await expectToleranceRefusal([...ok, "--tolerance", "+0.5"]);
  });

  test("T6 rejects whitespace-only tolerance spelling", async () => {
    await expectToleranceRefusal([...ok, "--tolerance", " "]);
  });

  test("T7 rejects space-padded tolerance spelling", async () => {
    await expectToleranceRefusal([...ok, "--tolerance", " 0.1 "]);
  });

  test("T8 rejects inline hexadecimal tolerance spelling", async () => {
    await expectToleranceRefusal([...ok, "--tolerance=0x10"]);
  });

  test("G1 a narrow decimal band still reports the regression", async () => {
    const result = await runDiff([...ok, "--tolerance", "0.01"]);

    expect(result.exitCode).toBe(3);
    expect(result.stdout).toContain("| perf | decode_tps | 10.00 | 9.50 | -0.50 | regressed |");
  });

  test("G2 a decimal band wider than the delta reports unchanged", async () => {
    const result = await runDiff([...ok, "--tolerance", "0.1"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("| perf | decode_tps | 10.00 | 9.50 | -0.50 | unchanged |");
  });

  test("G3 leading-dot and integer decimal spellings are accepted", async () => {
    for (const tolerance of [".5", "2"]) {
      stdoutBuf = "";
      stderrBuf = "";
      const result = await runDiff([...ok, "--tolerance", tolerance]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("| perf | decode_tps | 10.00 | 9.50 | -0.50 | unchanged |");
    }
  });

  test("G4 negative and non-numeric tolerances keep the numeric refusal", async () => {
    for (const tolerance of ["-1", "abc"]) {
      stdoutBuf = "";
      stderrBuf = "";
      await expectToleranceRefusal([...ok, "--tolerance", tolerance]);
    }
  });

  test("G5 omitting tolerance keeps the zero default", async () => {
    const result = await runDiff(ok);

    expect(result.exitCode).toBe(3);
    expect(result.stdout).toContain("| perf | decode_tps | 10.00 | 9.50 | -0.50 | regressed |");
  });
});
