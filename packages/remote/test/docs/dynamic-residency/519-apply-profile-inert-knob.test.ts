// Part of #519
import { describe, test } from "bun:test";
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

describe("#519 residency apply-profile inert-knob warnings", () => {
  test("D1: the status/plan/apply section documents apply-profile warning propagation", () => {
    expectPins(flat(sectionBody(SECTIONS.statusPlanApply) ?? ""), "statusPlanApply", [
      "`residencyApplyProfile` copies the plan's `inertKnobWarnings`",
      "`NotServingNode` and `ControllerActive` refusals carry no `inertKnobWarnings`",
      "`llamactl.residency.applyProfile` MCP tool",
    ]);
  });

  test("D2: source pins wire inert-knob warnings through apply-profile and MCP", () => {
    const applyProfile = readOrEmpty(join(REPO, "packages/remote/src/residency/apply-profile.ts"));
    expectPins(applyProfile, "apply-profile", ["plan.inertKnobWarnings"]);
    expectPins(
      enclosingBody(applyProfile, "export async function applyResidencyProfile("),
      "applyResidencyProfile",
      ["inertKnobWarnings"],
    );

    const mcp = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    expectPins(
      enclosingBody(mcp, "function registerResidencyApplyProfile("),
      "registerResidencyApplyProfile",
      ["inertKnobWarnings"],
    );
  });
});
