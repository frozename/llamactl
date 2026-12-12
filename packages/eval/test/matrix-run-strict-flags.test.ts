import { describe, expect, test } from "bun:test";

import { parseArgs } from "../src/matrix/cli.js";

const BASE = ["--models", "/tmp/m.json", "--workloads", "memory-efficacy-binary"];

describe("matrix run strict parseArgs refusals", () => {
  test("R1 an unknown underscored flag is refused", () => {
    expect(() => parseArgs([...BASE, "--out_db", "/tmp/x.db"])).toThrow("unknown flag '--out_db'");
  });

  test("R2 an inline-valued flag is refused as unknown", () => {
    expect(() => parseArgs([...BASE, "--out-db=/tmp/x.db"])).toThrow(
      "unknown flag '--out-db=/tmp/x.db'",
    );
  });

  test("R3 a stray positional argument is refused", () => {
    expect(() => parseArgs([...BASE, "extra"])).toThrow("unexpected argument 'extra'");
  });

  test("R4 a trailing valued flag is missing its value", () => {
    expect(() => parseArgs([...BASE, "--run-id"])).toThrow("missing value for --run-id");
  });

  test("R5 a valued flag may not swallow the next flag", () => {
    expect(() =>
      parseArgs([...BASE, "--report", "md", "--report-out", "--report-all-runs"]),
    ).toThrow("missing value for --report-out");
  });

  test("R6 a swallowed value reports the flag that lost it", () => {
    expect(() => parseArgs([...BASE, "--concurrency", "--report", "md"])).toThrow(
      "missing value for --concurrency",
    );
  });

  test("R7 a repeated valued flag is refused", () => {
    expect(() => parseArgs([...BASE, "--out-db", "/a.db", "--out-db", "/b.db"])).toThrow(
      "--out-db given more than once",
    );
  });

  test("R8 a repeated switch is refused", () => {
    expect(() => parseArgs([...BASE, "--report-all-runs", "--report-all-runs"])).toThrow(
      "--report-all-runs given more than once",
    );
  });

  test("R9 unknown flags are refused before report format validation", () => {
    expect(() => parseArgs([...BASE, "--report", "bothh", "--bogus"])).toThrow(
      "unknown flag '--bogus'",
    );
  });
});

describe("matrix run strict parseArgs regression guards", () => {
  test("G1 every known flag in separate form parses as before", () => {
    const args = parseArgs([
      ...BASE,
      "--out-db",
      "/tmp/x.db",
      "--concurrency",
      "3",
      "--report",
      "both",
      "--report-out",
      "/tmp/r",
      "--run-id",
      "r1",
      "--corpus-override",
      "memory-efficacy-binary=/tmp/c.jsonl",
    ]);

    expect(args.modelsPath).toBe("/tmp/m.json");
    expect(args.workloadsArg).toBe("memory-efficacy-binary");
    expect(args.outDb).toBe("/tmp/x.db");
    expect(args.concurrency).toBe(3);
    expect(args.report).toBe("both");
    expect(args.reportOut).toBe("/tmp/r");
    expect(args.runId).toBe("r1");
    expect(args.reportAllRuns).toBe(false);
    expect(args.corpusOverrides?.get("memory-efficacy-binary")).toBe("/tmp/c.jsonl");
  });

  test("G2 an empty concurrency value still falls back to 1", () => {
    expect(parseArgs([...BASE, "--concurrency", ""]).concurrency).toBe(1);
  });

  test("G3 a single-dash value is still a value", () => {
    expect(parseArgs([...BASE, "--run-id", "-x"]).runId).toBe("-x");
  });

  test("G4 report-all-runs parses alone and remains mutually exclusive with run-id", () => {
    expect(parseArgs([...BASE, "--report-all-runs"]).reportAllRuns).toBe(true);
    expect(() => parseArgs([...BASE, "--run-id", "r1", "--report-all-runs"])).toThrow(
      "--run-id and --report-all-runs are mutually exclusive",
    );
  });
});
