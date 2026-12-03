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

describe("#519 residency apply-profile warning text", () => {
  test("D1: the status/plan/apply section documents text warning propagation", () => {
    expectPins(flat(sectionBody(SECTIONS.statusPlanApply) ?? ""), "statusPlanApply", [
      "`llamactl residency apply-profile --node <name> --to <profile>` without `--json` prints each `knobScopeWarnings` entry and then each `inertKnobWarnings` entry as a `Warning:` line directly after its `Outcome:` line",
      "`residency apply-profile: warning: <text>`",
    ]);
  });

  test("D2: source pins wire warning text through apply-profile rendering and failures", () => {
    const src = readOrEmpty(join(REPO, "packages/cli/src/commands/residency.ts"));

    expectPins(
      enclosingBody(src, "export function renderResidencyApplyProfile("),
      "renderResidencyApplyProfile",
      ["inertKnobWarnings"],
    );
    expectPins(
      enclosingBody(src, "async function runResidencyApplyProfile("),
      "runResidencyApplyProfile",
      ["residency apply-profile: warning: "],
    );
  });
});
