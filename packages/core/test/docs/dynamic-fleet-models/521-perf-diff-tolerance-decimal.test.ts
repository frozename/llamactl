import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf diff tolerance decimal spelling", () => {
  const sec = flat(sectionBody(/^### Comparing perf runs for an arm/) ?? "");
  const diffPath = join(REPO, "packages/eval/src/perf/diff.ts");
  const diffSrc = readOrEmpty(diffPath);

  test("D1 parseTolerance pins the plain-decimal grammar and numeric refusal", () => {
    const body = enclosingBody(diffSrc, "function parseTolerance(");

    expect(body).toContain("/^(?:\\d+(?:\\.\\d*)?|\\.\\d+)$/");
    expect(body).toContain("if (raw === undefined) return 0;");
    expect(body).toContain("!Number.isFinite(value) || value < 0");
    expect(body).toContain("--tolerance must be a finite number >= 0");
  });

  test("D2 comparison documentation pins the canonical decimal contract", () => {
    expect(doc).toContain("### Comparing perf runs for an arm");
    for (const needle of [
      "plain decimal",
      "`0x10`",
      "`5e-2`",
      "one canonical spelling",
      "(`parseTolerance`, `packages/eval/src/perf/diff.ts`)",
    ]) {
      expect(sec, needle).toContain(needle);
    }
    expect(existsSync(diffPath)).toBe(true);
  });
});
