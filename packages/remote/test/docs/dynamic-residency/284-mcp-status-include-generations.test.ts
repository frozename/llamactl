import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, sectionRe } from "./helpers.js";

const MCP_OPT_IN_LEADING =
  "The MCP `llamactl.residency.status` tool takes the same opt-in as `includeGenerations: true`";

// Part of #284
// Kills: documenting the native-generation opt-in without the MCP schema and
// owner forward, or implementing it only in a comment.
describe("#284 MCP status includeGenerations", () => {
  test("D1 status, plan and apply-profile documents the MCP opt-in", () => {
    const section = sectionBody(sectionRe("status, plan and apply-profile")) ?? "";
    const paragraphs = section.split(/\n\s*\n/).map((part) => flat(part).trim());
    const paragraph = paragraphs.find((part) => part.startsWith(MCP_OPT_IN_LEADING)) ?? "";

    expect(paragraph, "MCP includeGenerations paragraph").not.toBe("");
    expect(paragraph).toContain("managed: true");
    expect(paragraph).toContain("nativeGenerationsObservedAtMs");
    expect(paragraph).toContain("nativeGenerations");
  });

  test("D2 the MCP residency source implements includeGenerations outside comments", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const uncommented = src
      .replaceAll(/\/\*[\s\S]*?\*\//g, "")
      .replaceAll(/(?<!\S)\/\/[^\n]*/g, "");

    expect(uncommented.includes("includeGenerations")).toBe(true);
  });
});
