import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const src = readOrEmpty(join(REPO, "packages/eval/src/matrix/diff.ts"));
const sec = flat(sectionBody(/^### Matrix diff flag refusals/) ?? "");

describe("#521 matrix diff strict flags documentation", () => {
  test("D1 readMatrixDiffFlag pins the argument refusal messages", () => {
    const body = enclosingBody(src, "function readMatrixDiffFlag(");
    for (const needle of [
      "unknown flag '",
      "unexpected argument '",
      "missing value for ",
      "takes no value",
    ]) {
      expect(body, needle).toContain(needle);
    }
  });

  test("D2 parseMatrixDiffFlags and parseArgs pin duplicate and format handling", () => {
    expect(enclosingBody(src, "function parseMatrixDiffFlags(")).toContain("given more than once");

    const parseArgsBody = enclosingBody(src, "export function parseArgs(");
    expect(parseArgsBody).toContain("parseMatrixDiffFlags(argv)");
    expect(parseArgsBody).toContain("--format must be md|csv|json, got: ");
  });

  test("D3 the documentation section pins the strict flag contract", () => {
    expect(sec.length).toBeGreaterThan(0);
    for (const needle of [
      "`diff: unknown flag '<arg>'`",
      "`diff: unexpected argument '<arg>'`",
      "`diff: missing value for <flag>`",
      "`diff: <flag> given more than once`",
      "`diff: --all-runs takes no value`",
      "`--flag=value`",
      "(`parseArgs`, `packages/eval/src/matrix/diff.ts`)",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("D4 the documentation section sits in the matrix-report neighborhood", () => {
    const lines = doc.split("\n");
    const unscored = lines.indexOf("### Unscored matrix cells for an arm");
    const strictFlags = lines.indexOf("### Matrix diff flag refusals");
    const provenance = lines.indexOf("### Provenance in a matrix report");

    expect(unscored).toBeGreaterThanOrEqual(0);
    expect(strictFlags).toBeGreaterThan(unscored);
    expect(strictFlags).toBeLessThan(provenance);
    expect(lines.slice(unscored + 1, provenance).some((line) => line.startsWith("## "))).toBe(
      false,
    );
  });
});
