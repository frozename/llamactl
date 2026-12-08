// Part of #518
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const outputSection = flat(
  sectionBody(/^### Reading `llamactl candidate test` output and refusals/) ?? "",
);
const flagSection = flat(
  sectionBody(/^### Reading the qualification flag in candidate test and workload\.list/) ?? "",
);

const candidatePath = join(REPO, "packages/cli/src/commands/candidate.ts");
const candidateSrc = readOrEmpty(candidatePath);
const cliTestPath = join(REPO, "packages/cli/test/candidate-summary-qualification.test.ts");

describe("#518 candidate test summary qualification documentation", () => {
  test("D1: candidate test output documents the local-only summary stage and its order", () => {
    expect(outputSection).toContain("`qualification=<stage>`");
    expect(outputSection).toContain("on the local node only");

    const relAt = outputSection.indexOf("`rel=<rel>`");
    const qualificationAt = outputSection.indexOf("`qualification=<stage>`");
    const machineAt = outputSection.indexOf(
      "`machine=<machine> mode=<mode> ctx=<ctx> build=<build>`",
    );
    expect(relAt).toBeGreaterThanOrEqual(0);
    expect(qualificationAt).toBeGreaterThan(relAt);
    expect(machineAt).toBeGreaterThan(qualificationAt);
  });

  test("D2: the qualification-flag section documents candidateSummaryStage and scope", () => {
    for (const needle of [
      "`candidateSummaryStage`",
      "`rel=<rel>`",
      "`qualification=<stage>`",
      "with `--node`",
      "`--json`",
    ]) {
      expect(flagSection, needle).toContain(needle);
    }
  });

  test("D3: candidateSummaryStage reads the routing qualification stage map", () => {
    expect(candidateSrc).toContain("export function candidateSummaryStage(");
    expect(enclosingBody(candidateSrc, "export function candidateSummaryStage(")).toContain(
      "workloadRuntime.catalogQualificationStages(",
    );
  });

  test("D4: formatCandidateSummary renders the injected qualification line", () => {
    expect(enclosingBody(candidateSrc, "export function formatCandidateSummary(")).toContain(
      "qualification=${qualificationStage}",
    );
  });

  test("D5: runTest injects the stage only on local dispatch", () => {
    const body = enclosingBody(candidateSrc, "async function runTest(");
    expect(body).toContain("candidateSummaryStage(result.rel)");
    expect(body).toContain("isLocalDispatch()");
  });

  test("D6: the paired CLI regression test is cited by path", () => {
    expect(existsSync(cliTestPath)).toBe(true);
  });
});
