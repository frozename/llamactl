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
// Kills: documenting or implementing managed forceUnload routing as a local
// convenience, contacting the owner before the confirm gate, or translating an
// unmarked owner's typed refusal into a generic transport failure.
describe("#284 MCP forceUnload managed owner routing", () => {
  test("D1 session affinity documents the managed routing contract", () => {
    const affinity = flat(sectionBody(sectionRe("session affinity")) ?? "");

    expectPins(affinity, "session affinity", [
      "With `managed: true` and `node`, the MCP `llamactl.residency.forceUnload` tool sends",
      "`residencyForceUnloadPreview`",
      "to the authenticated managed agent named by `node` through kubeconfig",
      "The `confirm: true` refusal still comes before the owner is contacted",
      "A managed runtime (one whose runtime directory carries the `managed-residency-v1` marker) currently refuses the wet `residencyForceUnload` with `ManagedForceUnloadRequiresOwner` before any work, so against a managed owner the tool returns `isError` with reason `ManagedOwnerUnavailable` and that message as `detail`",
      "an owner's `ok: false` refusal passes through unchanged as `isError` only from an authenticated agent without that marker",
      "without `managed` both calls stay inside the MCP server's own process",
    ]);
  });

  test("D2 managed routing uses the named owner client and the matching procedure", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const registerBody = enclosingBody(
      src,
      "function registerResidencyForceUnload(server: McpServer): void {",
    );

    expect(registerBody, "registerResidencyForceUnload managed branch").toContain(
      "managedForceUnload(",
    );

    const managedBody = enclosingBody(src, "async function managedForceUnload(");
    expectPins(managedBody, "managedForceUnload", [
      "getAuthenticatedAgentClientByName(node)",
      "residencyForceUnloadPreview.query(",
      "residencyForceUnload.mutate(",
      "managed: true requires node",
    ]);
  });
});
