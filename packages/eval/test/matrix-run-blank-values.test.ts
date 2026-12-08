import { describe, expect, test } from "bun:test";

import { parseArgs } from "../src/matrix/cli.js";

const BASE = ["--models", "/tmp/m.json", "--workloads", "memory-efficacy-binary"];

describe("#521 matrix run blank valued flags", () => {
  test("B1 an empty out-db value is refused", () => {
    expect(() => parseArgs([...BASE, "--out-db", ""])).toThrow("missing value for --out-db");
  });

  test("B2 a whitespace-only out-db value is refused", () => {
    expect(() => parseArgs([...BASE, "--out-db", " \t "])).toThrow("missing value for --out-db");
  });

  test("B3 an empty run-id value is refused", () => {
    expect(() => parseArgs([...BASE, "--run-id", ""])).toThrow("missing value for --run-id");
  });

  test("B4 a whitespace-only run-id value is refused", () => {
    expect(() => parseArgs([...BASE, "--run-id", "   "])).toThrow("missing value for --run-id");
  });

  test("B5 an empty run-id value is refused before the report-all-runs exclusion", () => {
    expect(() => parseArgs([...BASE, "--run-id", "", "--report-all-runs"])).toThrow(
      "missing value for --run-id",
    );
  });

  test("B6 an empty report-out value is refused", () => {
    expect(() => parseArgs([...BASE, "--report", "md", "--report-out", ""])).toThrow(
      "missing value for --report-out",
    );
  });

  test("B7 blank report-out is refused in the strict walk before report validation", () => {
    expect(() => parseArgs([...BASE, "--report-out", "  ", "--report", "bogus"])).toThrow(
      "missing value for --report-out",
    );
  });
});

describe("#521 matrix run blank value regression guards", () => {
  test("G1 an empty concurrency value still falls back to 1", () => {
    expect(parseArgs([...BASE, "--concurrency", ""]).concurrency).toBe(1);
  });

  test("G2 an empty corpus-override value is still read as given", () => {
    expect(parseArgs([...BASE, "--corpus-override", ""]).corpusOverrides).toBeUndefined();
  });

  test("G3 a non-blank out-db value is kept verbatim", () => {
    expect(parseArgs([...BASE, "--out-db", " x.db "]).outDb).toBe(" x.db ");
  });

  test("G4 a single-dash run-id value is still a value", () => {
    expect(parseArgs([...BASE, "--run-id", "-x"]).runId).toBe("-x");
  });

  test("G5 run-id and report-all-runs remain mutually exclusive", () => {
    expect(() => parseArgs([...BASE, "--run-id", "r1", "--report-all-runs"])).toThrow(
      "--run-id and --report-all-runs are mutually exclusive",
    );
  });
});
