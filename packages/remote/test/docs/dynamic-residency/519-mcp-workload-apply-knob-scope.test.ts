import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519

describe("#519 MCP workload.apply dry-run knob-scope warnings", () => {
  test("D1: the knobs section documents the MCP dry-run warning contract", () => {
    // Kills: the docs omitting the MCP surface, the output contract, or the warning order.
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "`llamactl.workload.apply`",
      "`dryRun`",
      "`knobScopeWarnings`",
      "`nodeRunKnobScopeWarnings`",
      "sorted by `metadata.name`",
      "`would`",
      "(Part of #519)",
    ];
    const paragraph = paragraphs.find((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(paragraph, "MCP workload.apply knob-scope warning paragraph").not.toBeUndefined();
    const text = paragraph ?? "";
    expect(text).toMatch(/`would`[^.]*\bunchanged/);
    expect(text).toMatch(/wet[^.]*\b(unchanged|carries no)/);
    expect(text).not.toContain("`llamactl apply -f`");
  });

  test("D2: workload.apply uses the shared NodeRun scope projection and advertises the field", () => {
    // Kills: the MCP dry run reimplementing the projection or hiding the new output field.
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/mutations.ts"));
    const start = src.indexOf("function registerWorkloadApply(");
    const rest = start === -1 ? "" : src.slice(start);
    const end = rest.indexOf("\nfunction register", 1);
    const slice = end === -1 ? rest : rest.slice(0, end);

    expect(slice).toContain("nodeRunKnobScopeWarnings(");
    expect(slice).toContain("listNodeRuns(");
    expect(slice).toContain("knobScopeWarnings");
    const description = /description:\s*"([^"\n]+)"/.exec(slice)?.[1] ?? "";
    expect(description).toContain("knobScopeWarnings");
  });
});
