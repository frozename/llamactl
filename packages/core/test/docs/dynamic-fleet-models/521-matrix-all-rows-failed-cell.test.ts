import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 all-rows-failed matrix cell", () => {
  const S = flat(sectionBody(/^### Unscored matrix cells for an arm/) ?? "");
  const runner = readOrEmpty(join(REPO, "packages/eval/src/matrix/runner.ts"));

  test("documentation pins the third unscored-cell case and the scored-row guard", () => {
    expect(S).toContain("The matrix runner writes such a cell in four cases");
    expect(S).toContain(
      '`{"error":"inference failed on every corpus row (<n>): <first line of the first inference error>"}`',
    );
    expect(S).toContain("a cell where at least one row scored keeps its `n_rows`");
    expect(S).not.toContain("two cases");
    expect(S).not.toContain("three cases");
  });

  test("runner source carries the all-rows-failed error template", () => {
    expect(enclosingBody(runner, "async function runWorkloadCell(").length).toBeGreaterThan(0);
    expect(runner).toContain("inference failed on every corpus row (");
  });
});
