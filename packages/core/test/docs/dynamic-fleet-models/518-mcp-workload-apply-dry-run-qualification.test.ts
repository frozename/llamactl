// Part of #518: MCP workload.apply dry-run flags experimental and degraded rels
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const HEADING = "### Qualification flag in the MCP workload.apply dry-run preview";
const RAW = sectionBody(/^### Qualification flag in the MCP workload\.apply dry-run preview$/);
const S = flat(RAW ?? "");
const MUTATIONS = readOrEmpty(join(REPO, "packages/mcp/src/tools/mutations.ts"));

function workloadApplyRegistration(src: string): string {
  const token = '"llamactl.workload.apply"';
  const start = src.indexOf(token);
  if (start < 0) return "";
  const end = src.indexOf("server.registerTool(", start + token.length);
  return src.slice(start, end < 0 ? src.length : end);
}

describe("#518 MCP workload.apply dry-run qualification flag", () => {
  test("D1: the section sits after Ops Chat list flags and before the exclusive window", () => {
    expect(RAW, "missing section").toBeDefined();

    const at = doc.indexOf(HEADING);
    expect(at).toBeGreaterThan(
      doc.indexOf("### Qualification flags in the Ops Chat catalog.list and workload.list tools"),
    );
    expect(at).toBeLessThan(doc.indexOf("## Exclusive-window runbook"));
  });

  test("D2: the section pins the preview shape, stages, implementation, and signal-only contract", () => {
    expect(RAW, "missing section").toBeDefined();

    for (const needle of [
      "`llamactl.workload.apply`",
      "`dryRun`",
      "`would`",
      "`qualificationStage`",
      "`catalogQualificationStages`",
      "`packages/mcp/src/tools/mutations.ts`",
      "`experimental`",
      "`degraded`",
      "hostedModels",
      "packages/mcp/test/workload-apply-dry-run-qualification-tool.test.ts",
    ]) {
      expect(S, needle).toContain(needle);
    }
    expect(S).toContain("`message` is unchanged");
    expect(S).toContain("never changes routing or what the wet apply does");
  });

  test("D3: the workload.apply registration computes stages and emits qualificationStage", () => {
    const body = workloadApplyRegistration(MUTATIONS);

    expect(body).toContain("catalogQualificationStages(");
    expect(body).toContain("qualificationStage");
  });
});
