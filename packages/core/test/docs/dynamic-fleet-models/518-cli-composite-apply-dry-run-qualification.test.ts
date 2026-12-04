// Part of #518
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#518 cli composite apply dry-run qualification output", () => {
  test("D1: qualification docs pin the dry-run suffix contract", () => {
    const q = flat(sectionBody(/^## Qualification and promotion/) ?? "");
    for (const needle of [
      "`llamactl composite apply --dry-run`",
      "`workload/<name> qualification=<stage>`",
      "packages/cli/test/composite-apply-dry-run-qualification.test.ts",
      "never changes the dry-run result or the exit code",
    ]) {
      expect(q).toContain(needle);
    }
  });

  test("D2: dry-run printing resolves workload stages through the catalog helper", () => {
    const src = readOrEmpty(join(REPO, "packages/cli/src/commands/composite.ts"));
    expect(enclosingBody(src, "function compositeWorkloadStages(")).toContain(
      "catalogQualificationStages(",
    );
    const printer = enclosingBody(src, "function printApplyDryRun(");
    expect(printer).toContain("compositeWorkloadStages(");
    expect(printer).toContain("qualification=");
  });
});
