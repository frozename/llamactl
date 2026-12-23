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

describe("#519 get noderuns file warnings", () => {
  test("D1: the knobs section documents get noderuns file warnings", () => {
    const section = flat(sectionBody(SECTIONS.knobs) ?? "");
    expectPins(section, "get noderuns file warnings", [
      "`llamactl get noderuns`",
      "`shadowedNodeRunWarning`",
      "`invalidNodeRunWarning`",
      "`No NodeRuns registered.`",
    ]);
  });

  test("D2: source pins name the shadowed and invalid helpers in get noderuns", () => {
    const workloadSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));
    const getNodeRuns = enclosingBody(workloadSrc, "async function runGetNodeRuns(");
    expect(getNodeRuns).not.toBe("");
    expect(getNodeRuns).toContain("listShadowedNodeRuns(");
    expect(getNodeRuns).toContain("shadowedNodeRunWarning(");
    expect(getNodeRuns).toContain("listInvalidNodeRuns(");
    expect(getNodeRuns).toContain("invalidNodeRunWarning(");
  });
});
