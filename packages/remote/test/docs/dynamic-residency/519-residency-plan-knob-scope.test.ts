// Part of #519
import { describe, test } from "bun:test";
import { join } from "node:path";

import {
  enclosingBody,
  expectPins,
  flat,
  readOrEmpty,
  REPO,
  sectionBody,
  SECTIONS,
} from "./helpers.js";

describe("#519 residency plan knob-scope warnings", () => {
  test("D1: the status/plan/apply section documents residencyPlan knob-scope warning ordering", () => {
    expectPins(flat(sectionBody(SECTIONS.statusPlanApply) ?? ""), "statusPlanApply", [
      "`residencyPlan` also reports `knobScopeWarnings`",
      "before the inert-knob `Warning:` lines",
      "the `llamactl.residency.plan` MCP tool",
    ]);
  });

  test("D2: source pins wire knob-scope warnings through the plan, router, CLI and MCP", () => {
    const procedures = readOrEmpty(join(REPO, "packages/remote/src/residency/procedures.ts"));
    expectPins(enclosingBody(procedures, "export function buildResidencyPlan("), "procedures", [
      "knobScopeWarnings",
    ]);

    const router = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
    expectPins(enclosingBody(router, "function residencyPlanFor("), "router", ["nodeRuns,"]);

    const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/residency.ts"));
    expectPins(cli, "cli", ["plan.knobScopeWarnings"]);

    const mcp = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    expectPins(enclosingBody(mcp, "function registerResidencyPlan("), "mcp", ["knobScopeWarnings"]);
  });
});
