import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519

describe("#519 MCP workload.apply dry-run inert-knob warnings", () => {
  test("D1: the knobs section documents the MCP dry-run inert warning contract", () => {
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "`llamactl.workload.apply`",
      "`dryRun`",
      "`inertKnobWarnings`",
      "`nodeRunInertKnobWarnings`",
      "`metadata.name`",
      "`knobScopeWarnings`",
      "(Part of #519)",
    ];
    const paragraph = paragraphs.find((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(paragraph, "MCP workload.apply inert-knob warning paragraph").not.toBeUndefined();
    const text = paragraph ?? "";
    expect(text).toMatch(/`would`[^.]*\bunchanged/);
    expect(text).toMatch(/wet[^.]*\b(unchanged|carries no)/);
    expect(text).not.toContain("`llamactl apply -f`");
  });

  test("D2: workload.apply uses the shared NodeRun inert projection and advertises the field", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/mutations.ts"));
    const start = src.indexOf("function registerWorkloadApply(");
    const rest = start === -1 ? "" : src.slice(start);
    const end = rest.indexOf("\nfunction register", 1);
    const slice = end === -1 ? rest : rest.slice(0, end);

    expect(slice).toContain("nodeRunInertKnobWarnings(");
    expect(slice).toContain("inertKnobWarnings");
    const description = /description:\s*"([^"\n]+)"/.exec(slice)?.[1] ?? "";
    expect(description).toContain("inertKnobWarnings");
  });
});
