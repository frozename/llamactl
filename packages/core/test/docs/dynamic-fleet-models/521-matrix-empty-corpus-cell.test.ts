import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 empty-corpus matrix cell", () => {
  const S = flat(sectionBody(/^### Unscored matrix cells for an arm/) ?? "");
  const runner = readOrEmpty(join(REPO, "packages/eval/src/matrix/runner.ts"));

  test("documentation pins the empty and malformed-corpus unscored-cell cases", () => {
    expect(S).toContain("The matrix runner writes such a cell in four cases");
    expect(S).toContain('`{"error":"corpus has no rows"}`');
    expect(S).toContain('`{"error":"every corpus line failed to parse as JSON (<n>)"}`');
    expect(S).not.toContain("three cases");
  });

  test("runner source carries the empty and malformed-corpus error templates", () => {
    expect(enclosingBody(runner, "async function runWorkloadCell(")).toContain(
      "emptyCorpusReason(corpusErrors)",
    );
    const body = enclosingBody(runner, "function emptyCorpusReason(");
    expect(body.length).toBeGreaterThan(0);
    expect(body).toContain("corpus has no rows");
    expect(body).toContain("every corpus line failed to parse as JSON (");
  });
});
