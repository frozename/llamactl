import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

describe("#519 expose inert-knob warnings", () => {
  test("D1: the knobs section documents expose-time inert warnings", () => {
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "`llamactl expose`",
      "`nodeRunInertKnobWarnings`",
      "`expose: warning:`",
      "`metadata.name`",
      "--json",
      "(Part of #519)",
    ];
    const matches = paragraphs.filter((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(matches.length, "expose inert-knob warning paragraph count").toBe(1);
    const text = matches[0] ?? "";
    expect(text).toMatch(/exit code\b[^.]*\bunchanged|\bunchanged\b[^.]*\bexit code/);
  });

  test("D2: source pins expose warnings to one shared scope and inert helper", () => {
    const exposeSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/expose.ts"));
    const signature = "function writeNodeRunKnobScopeWarnings(";
    expect(exposeSrc).toContain(signature);
    const start = exposeSrc.indexOf(signature);
    const end = exposeSrc.indexOf("\n}\n", start);
    const body = exposeSrc.slice(start, end === -1 ? undefined : end);
    expect(body).toContain("nodeRunKnobScopeWarnings(");
    expect(body).toContain("nodeRunInertKnobWarnings(");
  });
});
