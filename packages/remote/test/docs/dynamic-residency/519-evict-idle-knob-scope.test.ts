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

// Part of #519: the operator eviction surface must document and wire the same
// knob-scope warnings residency status/plan already expose.
describe("#519 evict-idle knob scope", () => {
  test("D1: operator idle eviction documents knob-scope warnings", () => {
    expectPins(flat(sectionBody(SECTIONS.operatorIdleEviction) ?? ""), "operator idle eviction", [
      "`knobScopeWarnings`",
      "`nodeRunKnobScopeMismatch`",
      "`residencyEvictIdle`",
      "`Warning:`",
      "sorted by `metadata.name`",
      "`Disabled`",
    ]);
  });

  test("D2: source pins wire warnings through remote, the router and MCP", () => {
    const procedures = readOrEmpty(join(REPO, "packages/remote/src/residency/procedures.ts"));
    const runIdleEviction = enclosingBody(procedures, "export async function runIdleEviction(");
    expect(runIdleEviction).not.toBe("");
    expect(
      runIdleEviction.includes("warningsFor(") ||
        runIdleEviction.includes("nodeRunKnobScopeWarnings("),
    ).toBe(true);

    const router = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
    const start = router.indexOf("residencyEvictIdle: t.procedure");
    const end = start === -1 ? -1 : router.indexOf("workloadApply:", start);
    const procedure = start === -1 ? "" : router.slice(start, end === -1 ? undefined : end);
    expect(procedure).toContain("knobScope:");

    const mcp = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const evictIdle = enclosingBody(mcp, "function registerResidencyEvictIdle(");
    expect(evictIdle).toContain("knobScopeWarnings");
  });
});
