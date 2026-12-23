import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519

describe("#519 composite apply CLI inert-knob warnings", () => {
  test("D1: the knobs section documents composite apply inert-knob warnings", () => {
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "`llamactl composite apply`",
      "`nodeRunInertKnobWarnings`",
      "`composite apply: warning:`",
      "`metadata.name`",
      "`spec.budget.memoryGiB`",
      "`spec.residency.safetyMarginRatio`",
      "`isLocalDispatch`",
      "(Part of #519)",
    ];
    const matches = paragraphs.filter((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(matches.length, "composite apply inert-knob warning paragraph count").toBe(1);
    const text = matches[0] ?? "";
    expect(text).toMatch(/exit code\b[^.]*\bunchanged|\bunchanged\b[^.]*\bexit code/);
    expect(text).toMatch(/stdout\b[^.]*\bunchanged|\bunchanged\b[^.]*\bstdout/);
  });

  test("D2: composite apply uses the shared inert-knob projection and local dispatch", () => {
    const source = readOrEmpty(join(REPO, "packages/cli/src/commands/composite.ts"));
    expect(source).toContain("nodeRunInertKnobWarnings(");
    expect(source).toContain("nodeRunKnobScopeWarnings(");
    expect(source).toContain("listNodeRuns(");
    expect(source).toContain("isLocalDispatch(");
  });
});
