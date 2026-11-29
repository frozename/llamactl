import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf diff strict flags", () => {
  const diffSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/diff.ts"));
  const sec = flat(sectionBody(/^### Comparing perf runs for an arm/) ?? "");

  test("single-token flag helper pins the rejection messages", () => {
    const body = enclosingBody(diffSrc, "function readPerfDiffFlag(");

    for (const needle of ["unknown flag '", "unexpected argument '", "missing value for "]) {
      expect(body, needle).toContain(needle);
    }
  });

  test("flag loop helper pins the repeated-flag rejection", () => {
    expect(enclosingBody(diffSrc, "function parsePerfDiffFlags(")).toContain(
      "given more than once",
    );
  });

  test("argument parser delegates to the strict flag loop and keeps the required-run refusal", () => {
    const body = enclosingBody(diffSrc, "function parsePerfDiffArgs(");

    expect(body).toContain("parsePerfDiffFlags(argv)");
    expect(body).toContain('"--base and --candidate are required"');
  });

  test("comparison documentation pins the strict flag contract", () => {
    expect(doc).toContain("### Comparing perf runs for an arm");
    for (const needle of [
      "`perf-diff: unknown flag '<arg>'`",
      "`perf-diff: unexpected argument '<arg>'`",
      "`perf-diff: missing value for <flag>`",
      "`perf-diff: <flag> given more than once`",
      "`--flag=value`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });
});
