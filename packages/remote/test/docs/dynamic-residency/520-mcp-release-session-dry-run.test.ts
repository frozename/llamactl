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
      "With `dryRun: true` the tool instead previews the release without `confirm`: it reads the session registry `snapshot()` instead of calling `releaseSession`, never drops the binding, and audits the preview with `dryRun: true`.",
      "The preview returns the payload the real call would return plus `dryRun: true`, `isError` on a refusal, with the same reasons and details for an idle id, an in-flight id with or without `force`, an unknown id, no session registry, a registry without per-session release, and a registry that throws the same error from `snapshot()` and `releaseSession`.",
      "It is not a full parity: it differs in two cases.",
      'A registry with `releaseSession` but no `snapshot()` refuses the preview as `SessionsUnknown` ("session registry could not preview <id> (no snapshot)") while the real call releases.',
      'A registry whose `snapshot()` throws refuses the preview as `SessionsUnknown` ("session registry could not release <id> (<message>)" with the `snapshot()` error) whatever its `releaseSession` would do.',
    ]);
    expect(affinity, "no full-parity claim").not.toContain(
      "(the same refusal reasons and details, `isError` on a refusal)",
    );
  });

  test("D4 the stated preview exceptions match the source", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const helper = enclosingBody(src, "function previewReleaseSession(");
    const real = enclosingBody(
      readOrEmpty(join(REPO, "packages/remote/src/residency/force-unload.ts")),
      "export function releaseResidencySession(opts: {",
    );

    expect(helper, "previewReleaseSession signature").not.toBe("");
    expect(real, "releaseResidencySession signature").not.toBe("");
    const throwDetail = "detail: `session registry could not release ${sessionId} (${msg})`,";
    expectPins(helper, "previewReleaseSession", [
      "detail: `session registry could not preview ${sessionId} (no snapshot)`,",
      throwDetail,
    ]);
    expectPins(real, "releaseResidencySession", [throwDetail]);
    expect(real, "the real release needs no snapshot").not.toContain("snapshot");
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
