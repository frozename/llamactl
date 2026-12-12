import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  enclosingBody,
  expectPins,
  flat,
  readOrEmpty,
  REPO,
  sectionBody,
  SECTIONS,
} from "./helpers.js";

describe("#519 get noderuns knob warnings", () => {
  test("D1: the knobs section documents get noderuns warnings", () => {
    const section = flat(sectionBody(SECTIONS.knobs) ?? "");
    expectPins(section, "get noderuns knob warnings", [
      "`llamactl get noderuns`",
      "`warning: `",
      "`nodeRunKnobScopeMismatch`",
      "`nodeRunInertKnobWarnings`",
      "`--json`",
    ]);
  });

  test("D2: source pins name both warning helpers in get noderuns", () => {
    const workloadSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));
    const getNodeRuns = enclosingBody(workloadSrc, "async function runGetNodeRuns(");
    expect(getNodeRuns).not.toBe("");
    expect(getNodeRuns).toContain("nodeRunKnobScopeMismatch(");
    expect(getNodeRuns).toContain("nodeRunInertKnobWarnings(");
  });
});
