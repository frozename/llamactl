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
// Kills: shipping the cancelOperation dry-run preview undocumented, ordering it
// after the confirm refusal, or implementing it through the wet cancel.
describe("#284 MCP cancelOperation dry-run preview", () => {
  test("D1 cancel and crash recovery documents the MCP dry-run contract", () => {
    const section = flat(sectionBody(SECTIONS.cancelRecovery) ?? "");
    const paragraph = flat(
      "The MCP `llamactl.residency.cancelOperation` tool (`packages/mcp/src/tools/residency.ts`) takes `operationId`, optional `dryRun` and `confirm`. Without `dryRun` it keeps the mutation contract above: it refuses before calling the router unless `confirm: true`, sends one `residencyCancelOperation` mutation inside the MCP server's own process, returns a refusal as `isError` with the payload, and audits the confirmed call with `dryRun: false`. With `dryRun: true` it instead sends one read-only `residencyCancelOperationPreview` query in the same process and `confirm` is not required; `dryRun` wins over `confirm`. The preview returns the same not-found / already-terminal / not-owned-by-this-process refusals plus `dryRun: true` (with `would-request-cancel` in place of `cancel-requested` for an owned in-flight switch), returns refusals as `isError`, audits the preview with `dryRun: true`, and never delivers the abort or creates the residency store.",
    );

    expectPins(section, "cancel recovery", [paragraph]);
  });

  test("D2 dryRun is previewed before the confirm refusal", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const body = enclosingBody(
      src,
      "function registerResidencyCancelOperation(server: McpServer): void {",
    );

    expect(body, "registerResidencyCancelOperation signature").not.toBe("");
    expect(body).toContain("residencyCancelOperationPreview(");
    const dryIdx = body.indexOf("if (dryRun");
    const refusalIdx = body.indexOf("refusing without confirm: true");
    expect(dryIdx, "dryRun branch present").toBeGreaterThanOrEqual(0);
    expect(refusalIdx, "confirm refusal follows the dryRun branch").toBeGreaterThan(dryIdx);
  });

  test("D3 the dryRun branch uses the preview query, never the wet cancel", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const body = enclosingBody(
      src,
      "function registerResidencyCancelOperation(server: McpServer): void {",
    );
    const dryIdx = body.indexOf("if (dryRun");
    const refusalIdx = body.indexOf("refusing without confirm: true");

    expect(dryIdx, "dryRun branch present").toBeGreaterThanOrEqual(0);
    expect(refusalIdx, "confirm refusal follows the dryRun branch").toBeGreaterThan(dryIdx);
    const branch = body.slice(dryIdx, refusalIdx);
    expect(branch).toContain("residencyCancelOperationPreview(");
    expect(branch).not.toContain("residencyCancelOperation({");
  });
});
