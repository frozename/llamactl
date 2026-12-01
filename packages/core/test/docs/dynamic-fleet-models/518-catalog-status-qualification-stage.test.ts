// Part of #518: catalog status qualificationStage readout
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Reading candidate rows with `catalog list` and `catalog status`/);

const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/catalog.ts"));

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

function bodyFrom(marker: string): string {
  const start = cli.indexOf(marker);
  expect(start, `${marker} present`).toBeGreaterThanOrEqual(0);
  const end = cli.indexOf("\n}\n", start);
  expect(end, `${marker} closing brace present`).toBeGreaterThan(start);
  return cli.slice(start, end);
}

describe("#518 catalog status qualificationStage", () => {
  test("documents the local status qualification readout contract", () => {
    const s = section();
    for (const needle of [
      "the catalog `qualification` meta",
      "`qualification=<stage>`",
      "`--json` adds `qualificationStage`",
      "`catalogQualificationStages`",
      "never changes routing or the exit code",
    ]) {
      expect(s, needle).toContain(needle);
    }
  });

  test("declares qualificationStage on StatusReport", () => {
    expect(bodyFrom("interface StatusReport {")).toContain(
      'qualificationStage?: "experimental" | "degraded";',
    );
  });

  test("resolves the node-local stage map in runStatus", () => {
    expect(bodyFrom("async function runStatus(")).toContain("catalogQualificationStages(resolved)");
  });

  test("prints the qualification line in the text readout", () => {
    expect(bodyFrom("function printStatusReport(")).toContain("qualification=${");
  });
});
