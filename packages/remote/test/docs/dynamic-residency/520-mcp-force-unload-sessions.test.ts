import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  enclosingBody,
  expectPins,
  flat,
  readOrEmpty,
  REPO,
  sectionBody,
  sectionRe,
} from "./helpers.js";

// Part of #520
// Kills: shipping the force-unload session read-out undocumented, or making
// the dry-run preview mutate sessions/leases instead of only reading them.
describe("#520 MCP force-unload session release", () => {
  test("D1 session affinity documents the force-unload session contract", () => {
    const affinity = flat(sectionBody(sectionRe("session affinity")) ?? "");
    expectPins(affinity, "session affinity", [
      "MCP `llamactl.residency.forceUnload`",
      "residencyForceUnloadPreview",
      "`wouldRevoke`",
      "`wouldReleaseSessions`",
      "the same `Unavailable`, `UnknownWorkload`, `DrainInProgress` and `AlreadyUnloaded` refusals",
    ]);
    expect(affinity, "session affinity has no sessionsDetail preview contract").not.toContain(
      "`sessionsDetail`",
    );
  });

  test("D2 forceUnload wires the session preview through the preview query", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const registration = enclosingBody(
      src,
      "function registerResidencyForceUnload(server: McpServer): void {",
    );
    expect(registration, "registerResidencyForceUnload signature").not.toBe("");
    expectPins(registration, "registerResidencyForceUnload", [
      "residencyForceUnloadPreview(",
      "wouldReleaseSessions",
    ]);
  });

  test("D3 the dry-run branch never touches sessions or leases directly", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const registration = enclosingBody(
      src,
      "function registerResidencyForceUnload(server: McpServer): void {",
    );

    expect(registration, "registerResidencyForceUnload signature").not.toBe("");
    const dryIdx = registration.indexOf("if (dryRun");
    const refusalIdx = registration.indexOf("refusing without confirm: true");
    expect(dryIdx, "dryRun branch present").toBeGreaterThanOrEqual(0);
    expect(refusalIdx, "confirm refusal follows the dryRun branch").toBeGreaterThan(dryIdx);
    const branch = registration.slice(dryIdx, refusalIdx);
    expect(branch).toContain("residencyForceUnloadPreview(");
    for (const forbidden of [
      "currentSessionRefcounts()",
      "activeSessions(",
      "forceRelease(",
      "checkUnload(",
      "releaseSession(",
      "residencyForceUnload({",
      "previewForceUnloadSessions(",
    ]) {
      expect(branch, `forceUnload dryRun ${forbidden}`).not.toContain(forbidden);
    }
  });
});
