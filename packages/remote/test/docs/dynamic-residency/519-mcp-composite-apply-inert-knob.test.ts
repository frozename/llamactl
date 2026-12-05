import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519

describe("#519 MCP composite.apply dry-run inert-knob warnings", () => {
  test("D1: the knobs section documents the MCP composite dry-run inert warning contract", () => {
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "`llamactl.composite.apply`",
      "`dryRun: true`",
      "`inertKnobWarnings`",
      "`nodeRunInertKnobWarnings`",
      "`metadata.name`",
      "`knobScopeWarnings`",
      "(Part of #519)",
    ];
    const matches = paragraphs.filter((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(matches.length, "MCP composite.apply inert-knob warning paragraph count").toBe(1);
    const text = matches[0] ?? "";
    expect(text).toMatch(/wet run[^.]*carries no/);
    expect(text).not.toContain("`isLocalDispatch`");
  });

  test("D2: composite.apply uses the shared NodeRun inert projection and advertises the field", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/composites.ts"));
    expect(src).toContain("nodeRunInertKnobWarnings(");
    expect(src).toContain("inertKnobWarnings");

    const start = src.indexOf('server.registerTool(\n    "llamactl.composite.apply",');
    const rest = start === -1 ? "" : src.slice(start);
    const end = rest.indexOf("\n\n  registerCompositeDestroy(server);", 1);
    const slice = end === -1 ? rest : rest.slice(0, end);
    const description = /description:\s*"([^"\n]+)"/.exec(slice)?.[1] ?? "";
    expect(description).toContain("inertKnobWarnings");
  });
});
