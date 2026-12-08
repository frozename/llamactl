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

const MANAGED_OWNER_PARAGRAPH =
  "With `managed: true` and `node`, the MCP `llamactl.residency.releaseSession` tool sends " +
  "the same `residencyReleaseSession` mutation, or with `dryRun: true` the read-only " +
  "`residencyReleaseSessionPreview` query, to the authenticated managed agent named by `node` " +
  "through kubeconfig, whose session registry holds the binding. The `confirm: true` refusal " +
  "still comes before the owner is contacted, and the owner's own refusals (`Unavailable`, " +
  "`SessionNotFound`, `SessionInFlight`, `SessionsUnknown`) pass through as `isError` with the " +
  "owner's payload. A missing `node`, a node that is not a pinned authenticated agent, or one " +
  "that cannot be reached returns `isError` with reason `ManagedOwnerUnavailable` and a " +
  "`detail` carrying the error message; without `managed` the tool stays process-local and " +
  "ignores `node` (Part of #284).";

// Part of #284
// Kills: documenting or implementing managed releaseSession as process-local,
// or letting a managed wet release run before the confirm refusal.
describe("#284 MCP releaseSession managed owner routing", () => {
  test("D1: session affinity documents the managed owner contract", () => {
    const affinity = flat(sectionBody(sectionRe("session affinity")) ?? "");

    expectPins(affinity, "session affinity", [MANAGED_OWNER_PARAGRAPH]);
  });

  test("D2: owner routing uses the authenticated managed client and leaves local preview untouched", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const owner = enclosingBody(src, "async function releaseSessionOnOwner(");
    const preview = enclosingBody(src, "function previewReleaseSession(");

    expect(owner, "releaseSessionOnOwner signature").not.toBe("");
    expectPins(owner, "releaseSessionOnOwner", [
      "getAuthenticatedAgentClientByName(node)",
      "client.residencyReleaseSessionPreview.query(",
      "client.residencyReleaseSession.mutate(",
    ]);
    expect(preview, "previewReleaseSession signature").not.toBe("");
    expect(preview, "previewReleaseSession owner helper").not.toContain("releaseSessionOnOwner");
    expect(preview, "previewReleaseSession managed client").not.toContain(
      "getAuthenticatedAgentClientByName",
    );
  });

  test("D3: managed dry-run and wet routing stay on opposite sides of the confirm refusal", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const registration = enclosingBody(
      src,
      "function registerResidencyReleaseSession(server: McpServer): void {",
    );

    expect(registration, "registerResidencyReleaseSession signature").not.toBe("");
    const dryOwner = registration.indexOf(
      "releaseSessionOnOwner(node, sessionId, force, true, signal)",
    );
    const refusal = registration.indexOf("refusing without confirm: true");
    const wetOwner = registration.indexOf(
      "releaseSessionOnOwner(node, sessionId, force, false, signal)",
    );
    expect(dryOwner, "managed dry-run owner call present").not.toBe(-1);
    expect(refusal, "confirm refusal present").not.toBe(-1);
    expect(wetOwner, "managed wet owner call present").not.toBe(-1);
    expect(dryOwner, "managed dry-run precedes confirm refusal").toBeLessThan(refusal);
    expect(refusal, "confirm refusal precedes managed wet release").toBeLessThan(wetOwner);
  });
});
