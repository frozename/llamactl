// Part of #518: qualification flags in bench schedule list and status
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const CLI_SRC = "packages/cli/src/commands/bench-schedule.ts";
const cli = readOrEmpty(join(REPO, CLI_SRC));
const S = sectionBody(/^### Qualification flags in bench schedule list and status/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

function citedPackagePaths(body: string): string[] {
  const matches = body.match(/\bpackages\/[A-Za-z0-9_./-]+\.ts\b/g) ?? [];
  return [...new Set(matches)].sort();
}

describe("#518 qualification flags in bench schedule list and status", () => {
  test("the section exists between the list-output and add-refusal sections", () => {
    const lines = doc.split("\n");
    const readingAt = lines.findIndex((line) =>
      line.startsWith("### Reading `bench schedule list` output and arguments"),
    );
    const qualificationAt = lines.findIndex((line) =>
      line.startsWith("### Qualification flags in bench schedule list and status"),
    );
    const refusalsAt = lines.findIndex((line) =>
      line.startsWith("### Argument refusals for bench schedule add"),
    );

    expect(readingAt).toBeGreaterThanOrEqual(0);
    expect(qualificationAt).toBeGreaterThanOrEqual(0);
    expect(refusalsAt).toBeGreaterThanOrEqual(0);
    expect(qualificationAt).toBeGreaterThan(readingAt);
    expect(qualificationAt).toBeLessThan(refusalsAt);
  });

  test("the section pins routing semantics and unchanged rows", () => {
    expectNeedles(section(), [
      "qualification=experimental",
      "qualification=degraded",
      "qualificationStage",
      "catalogQualificationStages",
      "exact model pin",
      "ranked behind healthy",
      "byte-identical",
      "unchanged",
    ]);
  });

  test("the CLI renderer reads catalog stages and appends the text suffix", () => {
    expect(cli).toContain("catalogQualificationStages");
    expect(enclosingBody(cli, "function formatScheduleRows(")).toContain('"  qualification="');
  });

  test("every package path cited by the section exists", () => {
    const paths = citedPackagePaths(section());
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
