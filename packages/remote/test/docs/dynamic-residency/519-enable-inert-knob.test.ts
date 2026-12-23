import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

describe("#519 enable inert-knob warnings", () => {
  test("D1: the knobs section documents enable-time inert warnings", () => {
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "`llamactl enable`",
      "`nodeRunInertKnobWarnings`",
      "`enable: warning:`",
      "`metadata.name`",
      "`llamactl disable`",
      "--managed",
      "(Part of #519)",
    ];
    const matches = paragraphs.filter((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(matches.length, "enable inert-knob warning paragraph count").toBe(1);
    const text = matches[0] ?? "";
    expect(text).toMatch(/exit code\b[^.]*\bunchanged|\bunchanged\b[^.]*\bexit code/);
    expect(text).not.toContain("`llamactl expose`");
    expect(text).not.toContain("`expose: warning:`");
  });

  test("D2: source pins enable warnings to one shared scope and inert helper", () => {
    const setEnabledSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/setEnabled.ts"));
    const signature = "function knobScopeWarnings(";
    const start = setEnabledSrc.indexOf(signature);
    const end = setEnabledSrc.indexOf("\n}\n", start);
    const body = setEnabledSrc.slice(start, end === -1 ? undefined : end);

    expect(body).toContain("nodeRunKnobScopeWarnings(");
    expect(body).toContain("nodeRunInertKnobWarnings(");
  });

  test("D3: the fleet doc no longer says an unmatched NodeRun prints no warning", () => {
    const fleet = flat(readOrEmpty(join(REPO, "docs/dynamic-fleet-models.md")));

    expect(fleet).not.toContain("When no such NodeRun exists it prints none.");
    expect(fleet).toContain("`nodeRunInertKnobWarnings`");
  });
});
