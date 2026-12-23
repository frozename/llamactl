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

// Part of #284
// Kills: shipping managed cancelOperation routing undocumented, or implementing
// it as a process-local call that never uses the authenticated owner client.
describe("#284 MCP cancelOperation managed owner routing", () => {
  test("D1 cancel and crash recovery documents the managed MCP contract", () => {
    const section = flat(sectionBody(SECTIONS.cancelRecovery) ?? "");
    const paragraph = flat(
      "With `managed: true` and `node`, the MCP `llamactl.residency.cancelOperation` tool sends the same `residencyCancelOperation` mutation, or with `dryRun: true` the read-only `residencyCancelOperationPreview` query, to the authenticated managed agent named by `node` through kubeconfig, so it reaches a switch started by `llamactl.residency.applyProfile` with `managed: true` in that owner process. The `confirm: true` refusal still comes before the owner is contacted. A missing `node`, a node that is not a pinned authenticated agent, or one that cannot be reached returns `isError` with reason `ManagedOwnerUnavailable` and a `detail` carrying the error message; without `managed` the tool stays process-local (Part of #284).",
    );

    expectPins(section, "cancel recovery", [paragraph]);
  });

  test("D2 managed cancel routes through the authenticated owner client", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const body = enclosingBody(
      src,
      "function registerResidencyCancelOperation(server: McpServer): void {",
    );

    expect(body, "registerResidencyCancelOperation signature").not.toBe("");
    const usesOwnerClient = body.includes("getAuthenticatedAgentClientByName");
    const usesManagedHelper = /managedCancel[A-Za-z0-9_]*\s*\(/.test(body);
    expect(usesOwnerClient || usesManagedHelper).toBe(true);
    expect(src).toContain("residencyCancelOperationPreview.query(");
    expect(src).toContain("residencyCancelOperation.mutate(");
  });
});
