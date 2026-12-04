// Part of #519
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

describe("#519 residency apply-profile knob-scope warnings", () => {
  test("D1: the status/plan/apply section documents apply-profile warning propagation", () => {
    expectPins(flat(sectionBody(SECTIONS.statusPlanApply) ?? ""), "statusPlanApply", [
      "`residencyApplyProfile` also copies the plan's `knobScopeWarnings`",
      "`NotServingNode` and `ControllerActive` refusals carry no `knobScopeWarnings`",
    ]);
  });

  test("D2: source pins wire knob-scope warnings through apply-profile", () => {
    const file = readOrEmpty(join(REPO, "packages/remote/src/residency/apply-profile.ts"));

    expectPins(file, "apply-profile", ["plan.knobScopeWarnings"]);
    expectPins(
      enclosingBody(file, "export async function applyResidencyProfile("),
      "applyResidencyProfile",
      ["knobScopeWarnings"],
    );
  });

  test("D3: docs and MCP describe apply-profile warnings on pre-sizing refusals", () => {
    const section = flat(sectionBody(SECTIONS.statusPlanApply) ?? "");
    expect(section).toContain("onto every planner refusal, including one that stops before sizing");

    const mcp = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    expect(enclosingBody(mcp, "function registerResidencyApplyProfile(")).toContain(
      "knobScopeWarnings",
    );
  });
});
