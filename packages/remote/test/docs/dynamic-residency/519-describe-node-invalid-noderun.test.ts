import { describe, expect, test } from "bun:test";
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

// Part of #519

describe("#519 describe node invalid-NodeRun warnings", () => {
  test("D1: the knobs section documents nodeBudget invalidNodeRunWarnings and their describe placement", () => {
    // Kills: the docs omitting the nodeBudget field, its MCP projection, or the warning order contract.
    expectPins(flat(sectionBody(SECTIONS.knobs) ?? ""), "describe node invalid-NodeRun warnings", [
      "`nodeBudget` also reports `invalidNodeRunWarnings`",
      "`llamactl describe node <name>` prints each invalid-NodeRun warning as a `Warning:` line after any knob-scope warnings and before any inert-knob warnings",
      "`llamactl.node.budget` MCP tool reports `invalidNodeRunWarnings`",
    ]);
  });

  test("D2: source pins wire invalid-NodeRun warnings through nodeBudget, renderNodeBudget and MCP", () => {
    // Kills: implementing only one surface while describe node and the MCP read-out drift apart.
    const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
    const start = routerSrc.indexOf("nodeBudget: t.procedure");
    const end = routerSrc.indexOf("residencyStatus: t.procedure");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const nodeBudget = routerSrc.slice(start, end);
    expect(nodeBudget).toContain("invalidNodeRunWarnings(");
    expect(nodeBudget).toContain("listInvalidNodeRuns(");

    const workloadSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));
    const renderBody = enclosingBody(workloadSrc, "export function renderNodeBudget(");
    expect(renderBody).not.toBe("");
    expect(renderBody).toContain("invalidNodeRunWarnings");

    const reads = readOrEmpty(join(REPO, "packages/mcp/src/tools/reads.ts"));
    expect(reads).toContain("invalidNodeRunWarnings");
  });
});
