// Part of #518: MCP workload.delete dry-run flags experimental and degraded rels
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const HEADING = "### Qualification flag in the MCP workload.delete dry-run preview";
const RAW = sectionBody(/^### Qualification flag in the MCP workload\.delete dry-run preview$/);
const S = flat(RAW ?? "");
const MUTATIONS = readOrEmpty(join(REPO, "packages/mcp/src/tools/mutations.ts"));

function workloadDeleteRegistration(src: string): string {
  const signature = "function registerWorkloadDelete(";
  const start = src.indexOf(signature);
  if (start < 0) return "";
  const end = src.indexOf("\n}\n", start + signature.length);
  return src.slice(start, end < 0 ? src.length : end);
}

describe("#518 MCP workload.delete dry-run qualification flag", () => {
  test("D1: the section sits after Ops Chat composite.apply flags and before the z13 template output", () => {
    expect(RAW, "missing section").toBeDefined();

    const at = doc.indexOf(HEADING);
    expect(at).toBeGreaterThan(
      doc.indexOf("### Qualification flag in the Ops Chat composite.apply dry-run preview"),
    );
    expect(at).toBeLessThan(
      doc.indexOf("### Reading `llamactl apply -f` output for a z13 template"),
    );
  });

  test("D2: the section pins the preview shape, stages, implementation, and signal-only contract", () => {
    expect(RAW, "missing section").toBeDefined();

    for (const needle of [
      "`llamactl.workload.delete`",
      "`dryRun`",
      "`qualificationStage`",
      "`catalogQualificationStages`",
      "`packages/mcp/src/tools/mutations.ts`",
      "`experimental`",
      "`degraded`",
      "`message` is unchanged",
      "never changes routing or what the wet delete does",
      "packages/mcp/test/workload-delete-dry-run-qualification-tool.test.ts",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("D3: the workload.delete registration computes stages and emits qualificationStage", () => {
    const body = workloadDeleteRegistration(MUTATIONS);

    expect(body).toContain("catalogQualificationStages(");
    expect(body).toContain("qualificationStage");
  });
});
