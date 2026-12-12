import { describe, expect, test } from "bun:test";

import { flat, sectionBody, SECTIONS } from "./helpers.js";

describe("#519 MCP composite apply knob-scope warnings", () => {
  test("D1: knobs section documents the composite.apply dry-run warning contract", () => {
    const knobs = flat(sectionBody(SECTIONS.knobs) ?? "");
    for (const pin of [
      "`llamactl.composite.apply` MCP tool",
      "`packages/mcp/src/tools/composites.ts`",
      "top-level `knobScopeWarnings` list",
      "The wet run (`dryRun: false`) carries no such field",
    ]) {
      expect(knobs, `knobs section pin ${pin}`).toContain(pin);
    }
  });
});
