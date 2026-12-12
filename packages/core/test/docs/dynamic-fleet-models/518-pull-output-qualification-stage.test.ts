// Part of #518
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Reading `llamactl pull` output and refusals/);
const cliPull = readOrEmpty(join(REPO, "packages/cli/src/commands/pull.ts"));

function section(): string {
  expect(S, "missing subsection").toBeDefined();
  return flat(S!);
}

describe("#518 pull output qualification stage", () => {
  test("D1 documents the pull qualification signal and its non-effect", () => {
    const body = section();
    for (const needle of [
      "`qualification=<stage>`",
      "`qualificationStage`",
      "experimental",
      "degraded",
      "`catalogQualificationStages`",
      "right after the `Pulled <rel>` line",
      "before the tune summary",
      "never changes the pull, the auto-tune or the exit code",
      "even with `--node`",
      "The bulk form is never flagged",
      "`{ ...result, tune }`",
    ]) {
      expect(body, needle).toContain(needle);
    }
  });

  test("D2 source pins flag only file and candidate success rendering", () => {
    expect(cliPull).toContain("catalogQualificationStages(");
    expect(enclosingBody(cliPull, "function renderPullFileSuccess(")).toContain("qualification=");
    expect(enclosingBody(cliPull, "function renderPullCandidateSuccess(")).toContain(
      "qualification=",
    );
    expect(enclosingBody(cliPull, "async function runPullRepo(")).not.toContain("qualification");
  });
});
