import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

describe("#519 apply workload inert-knob warnings", () => {
  test("D1: the knobs section documents apply-time ModelRun and ModelHost inert warnings", () => {
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "`llamactl apply -f`",
      "ModelRun",
      "ModelHost",
      "`nodeRunInertKnobWarnings`",
      "`apply: warning:`",
      "`metadata.name`",
      "(Part of #519)",
      "after",
    ];
    const paragraph = paragraphs.find((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(paragraph, "apply inert-knob warning paragraph").not.toBeUndefined();
    const text = paragraph ?? "";
    expect(text).toMatch(/exit code\b[^.]*\bunchanged|\bunchanged\b[^.]*\bexit code/);
    expect(text).toMatch(/--json/);
  });

  test("D2: source pins apply warnings to one shared scope and inert helper", () => {
    const workloadSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));
    const signature = "function writeNodeRunKnobApplyWarnings(";
    expect(workloadSrc).toContain(signature);
    const start = workloadSrc.indexOf(signature);
    const end = workloadSrc.indexOf("\n}\n", start);
    const body = workloadSrc.slice(start, end === -1 ? undefined : end);
    expect(body).toContain("nodeRunKnobScopeWarnings(");
    expect(body).toContain("nodeRunInertKnobWarnings(");
  });
});
