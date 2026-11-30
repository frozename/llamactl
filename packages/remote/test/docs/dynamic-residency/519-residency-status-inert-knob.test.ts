import { describe, test } from "bun:test";
import { join } from "node:path";

import { expectPins, flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519: docs and implementation surfaces must agree that a NodeRun
// budget making safetyMarginRatio inert is reported by residencyStatus,
// rendered by the CLI, and exposed through MCP.
describe("#519 residency status inert-knob warnings", () => {
  test("D1: the knobs section documents residencyStatus inertKnobWarnings ordering", () => {
    expectPins(flat(sectionBody(SECTIONS.knobs) ?? ""), "knobs", [
      "`residencyStatus` reports `inertKnobWarnings`",
      "after the invalid-NodeRun warnings",
    ]);
  });

  test("D2: source pins wire inert-knob warnings through the router, CLI and MCP", () => {
    const procedures = readOrEmpty(join(REPO, "packages/remote/src/residency/procedures.ts"));
    expectPins(procedures, "procedures", ["nodeRunInertKnobWarnings(", "inertKnobWarnings"]);

    const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/residency.ts"));
    expectPins(cli, "cli", ["s.inertKnobWarnings"]);

    const mcp = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    expectPins(mcp, "mcp", ["inertKnobWarnings"]);
  });
});
