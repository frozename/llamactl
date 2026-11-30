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
// Kills: shipping the releaseSession dry-run preview undocumented, or making
// the preview mutate sessions instead of only reading their snapshot.
describe("#284 MCP releaseSession dry-run preview", () => {
  test("D1 session affinity documents the releaseSession dry-run contract", () => {
    const affinity = flat(sectionBody(sectionRe("session affinity")) ?? "");

    expectPins(affinity, "session affinity", [
      "`dryRun: true`",
      "`llamactl.residency.releaseSession`",
      "The MCP `llamactl.residency.releaseSession` tool (`packages/mcp/src/tools/residency.ts`) sends the same mutation inside the MCP server's own process: it takes `sessionId`, optional `force` and `confirm`, refuses without `confirm: true` before calling the router, returns a refusal as `isError` with the payload, audits each confirmed call, and is not in the Ops Chat dispatch.",
      "With `dryRun: true` the tool instead previews the release without `confirm`: it reads the session registry `snapshot()` and returns the payload the real call would return plus `dryRun: true` (the same refusal reasons and details, `isError` on a refusal), never drops the binding, and audits the preview with `dryRun: true`.",
    ]);
  });

  test("D2 the release preview only reads the installed registry snapshot", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const helper = enclosingBody(src, "function previewReleaseSession(");

    expect(helper, "previewReleaseSession signature").not.toBe("");
    expectPins(helper, "previewReleaseSession", ["currentSessionRefcounts()", ".snapshot("]);
    for (const forbidden of [
      "releaseSession(",
      "forceRelease(",
      "checkUnload(",
      ".acquire(",
      ".release(",
      ".touch(",
      "residencyReleaseSession(",
    ]) {
      expect(helper, `previewReleaseSession ${forbidden}`).not.toContain(forbidden);
    }
  });

  test("D3 dryRun is previewed before the confirm refusal", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const registration = enclosingBody(
      src,
      "function registerResidencyReleaseSession(server: McpServer): void {",
    );

    expect(registration, "registerResidencyReleaseSession signature").not.toBe("");
    expectPins(registration, "registerResidencyReleaseSession", [
      "previewReleaseSession(sessionId, force)",
      "dryRun",
    ]);
    const dryRunBranch = registration.indexOf("if (dryRun");
    const refusal = registration.indexOf("refusing without confirm: true");
    expect(dryRunBranch, "dryRun branch present").not.toBe(-1);
    expect(refusal, "confirm refusal present").not.toBe(-1);
    expect(dryRunBranch, "dryRun branch precedes confirm refusal").toBeLessThan(refusal);
  });
});
