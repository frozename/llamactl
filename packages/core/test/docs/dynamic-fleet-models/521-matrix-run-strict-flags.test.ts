import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const src = readOrEmpty(join(REPO, "packages/eval/src/matrix/cli.ts"));
const S = flat(sectionBody(/^### Running the eval matrix for an arm/) ?? "");

describe("#521 matrix run strict flags documentation", () => {
  test("D1 strict flag helpers pin the argument refusal messages", () => {
    const reader = enclosingBody(src, "function readMatrixRunFlag(");
    expect(reader.length).toBeGreaterThan(0);
    for (const needle of ["unknown flag '", "unexpected argument '", "missing value for "]) {
      expect(reader, needle).toContain(needle);
    }

    const assertions = enclosingBody(src, "function assertMatrixRunFlags(");
    expect(assertions).toContain("given more than once");
    expect(assertions).toContain("readMatrixRunFlag(");
  });

  test("D2 parseArgs validates strict flags before report format", () => {
    const parseArgsBody = enclosingBody(src, "export function parseArgs(");
    const strictAt = parseArgsBody.indexOf("assertMatrixRunFlags(argv);");
    expect(strictAt).toBeGreaterThanOrEqual(0);
    expect(strictAt).toBeLessThan(parseArgsBody.indexOf("parseReportFormat("));
  });

  test("D3 the documentation section pins the strict flag contract", () => {
    for (const needle of [
      "`unknown flag '<arg>'`",
      "`unexpected argument '<arg>'`",
      "`missing value for <flag>`",
      "`<flag> given more than once`",
      "`--flag=value`",
      "`assertMatrixRunFlags`",
    ]) {
      expect(S, needle).toContain(needle);
    }
    expect(S.indexOf("`unknown flag '<arg>'`")).toBeLessThan(
      S.indexOf("`unknown report format: <value>`"),
    );
  });
});
