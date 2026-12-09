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

// Part of #284
// Kills: shipping the forceUnload dry-run preview undocumented, ordering it
// after the confirm refusal, or implementing it through the wet unload or a
// local session-only helper.
describe("#284 MCP forceUnload dry-run preview", () => {
  test("D1 session affinity documents the MCP dry-run contract", () => {
    const affinity = flat(sectionBody(sectionRe("session affinity")) ?? "");

    expectPins(affinity, "session affinity", [
      "The MCP `llamactl.residency.forceUnload` tool (`packages/mcp/src/tools/residency.ts`) takes `workload`, `reason`, optional `dryRun`, `confirm`, `managed` and `node`. Without `dryRun` it keeps the mutation contract above: it refuses before calling the router unless `confirm: true`, sends one `residencyForceUnload` mutation inside the MCP server's own process, returns a refusal as `isError` with the payload, and audits the confirmed call with `dryRun: false`.",
      "With `dryRun: true` it instead sends one read-only `residencyForceUnloadPreview` query in the same process and `confirm` is not required; `dryRun` wins over `confirm`.",
      "The preview returns the same `Unavailable`, `UnknownWorkload`, `DrainInProgress` and `AlreadyUnloaded` refusals plus `dryRun: true` (with `wouldRevoke` and `wouldReleaseSessions` in place of `revoked` and `releasedSessions` for an open workload), returns refusals as `isError`, audits the preview with `dryRun: true`, and never drains, revokes leases, releases sessions or stops the workload.",
    ]);
  });

  test("D2 the dryRun branch uses the preview query, never the wet unload", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const body = enclosingBody(
      src,
      "function registerResidencyForceUnload(server: McpServer): void {",
    );

    expect(body, "registerResidencyForceUnload signature").not.toBe("");
    const dryIdx = body.indexOf("if (dryRun");
    const refusalIdx = body.indexOf("refusing without confirm: true");
    expect(dryIdx, "dryRun branch present").toBeGreaterThanOrEqual(0);
    expect(refusalIdx, "confirm refusal follows the dryRun branch").toBeGreaterThan(dryIdx);
    const branch = body.slice(dryIdx, refusalIdx);
    expect(branch).toContain("residencyForceUnloadPreview(");
    expect(branch).not.toContain("residencyForceUnload({");
    expect(branch).not.toContain("forceRelease(");
    expect(branch).not.toContain("releaseSession(");
    expect(branch).not.toContain("previewForceUnloadSessions(");
  });

  test("D3 the MCP source has no local force-unload session preview helper", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));

    expect(src).not.toContain("function previewForceUnloadSessions(");
  });
});
