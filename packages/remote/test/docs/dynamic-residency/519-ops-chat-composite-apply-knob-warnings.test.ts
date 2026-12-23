// Part of #519: Ops Chat composite.apply dry-run knob warnings doc and source pins
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

const FLEET_DOC = join(REPO, "docs/dynamic-fleet-models.md");
const KNOB_WARNINGS_SRC = join(REPO, "packages/remote/src/ops-chat/composite-knob-warnings.ts");
const DISPATCH_SRC = join(REPO, "packages/remote/src/ops-chat/dispatch.ts");
const COMPOSITE_SECTION_HEADING =
  "### Qualification flag in the Ops Chat composite.apply dry-run preview";

// The shared sectionBody only reads docs/dynamic-residency.md; the Ops Chat
// composite.apply dry-run preview section lives in docs/dynamic-fleet-models.md.
function fleetSection(heading: string): string {
  const raw = readOrEmpty(FLEET_DOC);
  const start = raw.indexOf(`${heading}\n`);
  if (start === -1) return "";
  const rest = raw.slice(start + heading.length + 1);
  const end = rest.search(/^#{1,6} /m);
  return end === -1 ? rest : rest.slice(0, end);
}

describe("#519 Ops Chat composite.apply dry-run knob warnings", () => {
  test("D1: the knobs section documents the Ops Chat composite dry-run warning contract", () => {
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "Ops Chat",
      "`llamactl.composite.apply`",
      "`packages/remote/src/ops-chat/dispatch.ts`",
      "`knobScopeWarnings`",
      "`inertKnobWarnings`",
      "`nodeRunKnobScopeWarnings`",
      "`nodeRunInertKnobWarnings`",
      "`auto`",
      "(Part of #519)",
    ];
    const matches = paragraphs.filter((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(matches.length, "Ops Chat composite.apply knob warning paragraph count").toBe(1);
    const text = matches[0] ?? "";
    expect(text).toMatch(/wet run[^.]*carries no/);
    expect(text).not.toContain("`dryRun: true`");
  });

  test("D2: composite.apply dry run routes through the shared knob-warning projection", () => {
    const knobSrc = readOrEmpty(KNOB_WARNINGS_SRC);
    expect(knobSrc).toContain("export function compositeDryRunKnobWarnings(");
    expect(knobSrc).toContain("nodeRunKnobScopeWarnings(");
    expect(knobSrc).toContain("nodeRunInertKnobWarnings(");
    expect(knobSrc).toContain("listNodeRuns(");

    const dispatchSrc = readOrEmpty(DISPATCH_SRC);
    const body = enclosingBody(dispatchSrc, "async function runCompositeApply(");
    expect(body).toContain("compositeDryRunKnobWarnings(");
    expect(body).toContain("compositeDryRunQualificationStages(");
  });

  test("D3: the fleet doc drops the omitted-key sentence and mentions knobScopeWarnings", () => {
    const fleet = flat(readOrEmpty(FLEET_DOC));
    expect(fleet).not.toContain(
      "when nothing is flagged the key is omitted and the reply is returned unchanged",
    );

    const section = fleetSection(COMPOSITE_SECTION_HEADING);
    expect(section, "missing Ops Chat composite.apply dry-run section").not.toBe("");
    expect(flat(section)).toContain("`knobScopeWarnings`");
  });
});
