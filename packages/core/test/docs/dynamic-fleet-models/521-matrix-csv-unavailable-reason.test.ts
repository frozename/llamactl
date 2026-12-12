import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521.
describe("#521 matrix csv unavailable reason documentation", () => {
  const report = readOrEmpty(join(REPO, "packages/eval/src/matrix/report.ts"));
  const S = flat(sectionBody(/^### Unscored matrix cells for an arm/) ?? "");

  test("documents unavailable_reason rows in the csv report", () => {
    for (const needle of [
      "The CSV report adds one `unavailable_reason,<model>,<workload>,<reason>` row per unscored cell",
      "after its `errors` rows",
      "the same reason as the `## Unavailable cells` line",
      "adds none when every cell scored",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("renderCsvReport source emits unavailable_reason rows", () => {
    const csvBody = enclosingBody(report, "export function renderCsvReport(");

    expect(csvBody.length).toBeGreaterThan(0);
    expect(csvBody).toContain('"unavailable_reason"');
  });
});
