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

describe("#519 residency apply-profile knob-scope warning text", () => {
  test("D1: the status/plan/apply section documents text warning propagation order", () => {
    expectPins(flat(sectionBody(SECTIONS.statusPlanApply) ?? ""), "statusPlanApply", [
      "prints each `knobScopeWarnings` entry and then each `inertKnobWarnings` entry as a `Warning:` line directly after its `Outcome:` line",
      "knob-scope warnings first",
    ]);
  });

  test("D2: source pins wire knob-scope warning text through apply-profile rendering and failures", () => {
    const src = readOrEmpty(join(REPO, "packages/cli/src/commands/residency.ts"));

    expectPins(
      enclosingBody(src, "export function renderResidencyApplyProfile("),
      "renderResidencyApplyProfile",
      ["knobScopeWarnings"],
    );
    expectPins(
      enclosingBody(src, "async function runResidencyApplyProfile("),
      "runResidencyApplyProfile",
      ["knobScopeWarnings"],
    );
  });
});
