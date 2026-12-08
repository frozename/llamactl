import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const src = readOrEmpty(join(REPO, "packages/eval/src/matrix/cli.ts"));
const S = flat(sectionBody(/^### Running the eval matrix for an arm/) ?? "");

describe("#521 matrix run blank values documentation", () => {
  test("D1 cli.ts declares the non-blank matrix run flags", () => {
    const declaration = /const MATRIX_RUN_NON_BLANK_FLAGS[\s\S]*?;/.exec(src)?.[0] ?? "";
    for (const flag of ["--out-db", "--run-id", "--report-out"]) {
      expect(declaration, flag).toContain(`"${flag}"`);
    }
  });

  test("D2 the strict flag reader applies the non-blank set with trim", () => {
    const reader = enclosingBody(src, "function readMatrixRunFlag(");
    expect(reader).toContain("MATRIX_RUN_NON_BLANK_FLAGS");
    expect(reader).toContain(".trim()");
  });

  test("D3 the documentation section pins the blank-value refusal contract", () => {
    expect(S).toMatch(
      /[^.]*`--out-db`[^.]*`--run-id`[^.]*`--report-out`[^.]*`missing value for <flag>`[^.]*\./,
    );
    expect(S).toContain("Any other empty value is still read as given");
  });

  test("D4 the old bare empty-value sentence is gone", () => {
    expect(S).not.toContain("An empty value is still read as given.");
  });
});
