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

// Part of #519

describe("#519 describe noderun inert knob", () => {
  // Kills: the docs omitting the advisory contract for a ratio made inert by an explicit budget.
  test("D1: the knobs section documents the inert safetyMarginRatio warning", () => {
    const section = flat(sectionBody(SECTIONS.knobs) ?? "");
    expectPins(section, "describe noderun inert knob", [
      "`nodeRunInertKnobWarnings`",
      "`apply: warning:`",
      "`inertKnobWarnings`",
      "`llamactl describe noderun <name>`",
    ]);
  });

  // Kills: describe missing the shared helper while apply retains it, or the JSON field being dropped.
  test("D2: source pins name the inert-knob helper in describe and apply", () => {
    const workloadSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));
    const describeNodeRun = enclosingBody(workloadSrc, "async function runDescribeNodeRun(");
    expect(describeNodeRun).not.toBe("");
    expect(describeNodeRun).toContain("nodeRunInertKnobWarnings(");
    expect(describeNodeRun).toContain("inertKnobWarnings");

    const applyNodeRun = enclosingBody(workloadSrc, "async function applyNodeRunFromRaw(");
    expect(applyNodeRun).not.toBe("");
    expect(applyNodeRun).toContain("nodeRunInertKnobWarnings(");
  });
});
