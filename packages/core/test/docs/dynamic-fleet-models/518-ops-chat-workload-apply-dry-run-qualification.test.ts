// Part of #518: Ops Chat workload.apply dry-run flags experimental and degraded rels
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const HEADING = "### Qualification flag in the Ops Chat workload.apply dry-run preview";
const RAW = sectionBody(/^### Qualification flag in the Ops Chat workload\.apply dry-run preview$/);
const S = flat(RAW ?? "");
const MCP_RAW = sectionBody(/^### Qualification flag in the MCP workload\.apply dry-run preview$/);
const MCP_S = flat(MCP_RAW ?? "");
const DISPATCH = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));

function workloadApplyCase(src: string): string {
  const token = 'case "llamactl.workload.apply"';
  const start = src.indexOf(token);
  if (start < 0) return "";
  const end = src.indexOf('case "', start + token.length);
  return src.slice(start, end < 0 ? src.length : end);
}

describe("#518 Ops Chat workload.apply dry-run qualification flag", () => {
  test("D1: the section sits between the MCP apply preview and the z13 apply output", () => {
    const at = doc.indexOf(HEADING);
    const mcpAt = doc.indexOf("### Qualification flag in the MCP workload.apply dry-run preview");
    const z13At = doc.indexOf("### Reading `llamactl apply -f` output for a z13 template");

    expect(at, "missing Ops Chat workload.apply dry-run heading").toBeGreaterThanOrEqual(0);
    expect(mcpAt, "missing MCP workload.apply dry-run heading").toBeGreaterThanOrEqual(0);
    expect(z13At, "missing z13 apply output heading").toBeGreaterThanOrEqual(0);
    expect(at).toBeGreaterThan(mcpAt);
    expect(at).toBeLessThan(z13At);
  });

  test("D2: the section pins the preview shape, stages, implementation, and signal-only contract", () => {
    expect(RAW, "missing section").toBeDefined();

    for (const needle of [
      "`llamactl.workload.apply`",
      "`wouldApply`",
      "`bytes`",
      "`qualificationStage`",
      "`catalogQualificationStages`",
      "`packages/remote/src/ops-chat/dispatch.ts`",
      "`experimental`",
      "`degraded`",
      "hostedModels",
      "carries the alias string",
      "packages/remote/test/ops-chat-workload-apply-dry-run-qualification.test.ts",
      "never changes routing or what the wet apply does",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("D3: the MCP section no longer says Ops Chat is unflagged", () => {
    expect(MCP_RAW, "missing MCP section").toBeDefined();

    expect(MCP_S).not.toContain("still previews only");
    expect(MCP_S).not.toContain("carries no flag");
  });

  test("D4: the workload.apply dispatch case computes stages and emits qualificationStage", () => {
    const body = workloadApplyCase(DISPATCH);

    expect(body).toContain("catalogQualificationStages(");
    expect(body).toContain("qualificationStage");
  });
});
