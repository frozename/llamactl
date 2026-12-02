import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const q = flat(sectionBody(/^## Qualification and promotion/) ?? "");

describe("#518 embersynth sync degradedNodes doc", () => {
  test("D1: qualification docs pin the sync degradedNodes contract", () => {
    for (const needle of [
      "`llamactl.embersynth.sync`",
      "`degradedNodes`",
      "the key is omitted when no node fell back to a degraded rel",
    ]) {
      expect(q).toContain(needle);
    }
  });

  test("D2: the embersynth MCP tool names the sync degradedNodes stage source", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/embersynth.ts"));
    expect(src).toContain("degradedNodes");
    expect(src).toContain("embersynthQualificationStages");
  });
});
