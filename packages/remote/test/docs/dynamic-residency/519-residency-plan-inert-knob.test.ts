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

describe("#519 residency plan inert-knob warnings", () => {
  test("D1: the status/plan/apply section documents residencyPlan warning ordering", () => {
    expectPins(flat(sectionBody(SECTIONS.statusPlanApply) ?? ""), "statusPlanApply", [
      "`residencyPlan` reports `inertKnobWarnings`",
      "directly after its `Budget:` line",
      "a planner refusal such as `Cooldown`",
    ]);
  });

  test("D2: source pins wire inert-knob warnings through buildResidencyPlan and the CLI", () => {
    const procedures = readOrEmpty(join(REPO, "packages/remote/src/residency/procedures.ts"));
    expectPins(enclosingBody(procedures, "export function buildResidencyPlan("), "procedures", [
      "nodeRunInertKnobWarnings(",
      "inertKnobWarnings",
    ]);

    const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/residency.ts"));
    expectPins(cli, "cli", ["plan.inertKnobWarnings"]);
  });
});
