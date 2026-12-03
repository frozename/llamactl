import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519

describe("#519 enable and expose knob-scope warnings", () => {
  test("D1: the knobs section documents enable and expose scope warnings", () => {
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "`llamactl enable`",
      "`llamactl expose`",
      "`enable: warning:`",
      "`expose: warning:`",
      "`nodeRunKnobScopeMismatch`",
      "sorted by `metadata.name`",
      "`llamactl disable`",
      "(Part of #519)",
    ];
    const matches = paragraphs.filter((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(matches, "enable/expose knob-scope warning paragraph count").toHaveLength(1);
    const text = matches[0] ?? "";
    expect(text).toMatch(/exit code\b[^.]*\bunchanged|\bunchanged\b[^.]*\bexit code/);
    expect(text).toContain("--managed");
  });

  test("D2: source pins wire the shared warning projection into enable and expose", () => {
    const setEnabledSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/setEnabled.ts"));
    expect(setEnabledSrc).toContain("nodeRunKnobScopeWarnings(");

    const exposeSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/expose.ts"));
    expect(exposeSrc).toContain("nodeRunKnobScopeWarnings(");
    expect(exposeSrc).toContain("expose: warning: ");

    const enableSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/enable.ts"));
    expect(enableSrc).toContain("enable: warning: ");
  });
});
