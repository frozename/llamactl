import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

function serverSource(): string {
  return readOrEmpty(join(REPO, "packages/cli/src/commands/server.ts"));
}

describe("#518 server status qualification stage", () => {
  test("D1 documents the server status qualification flag contract", () => {
    const section = sectionBody(/^### Reading the qualification flag in server status/);
    expect(section).toBeDefined();
    const body = flat(section ?? "");
    for (const needle of [
      "`llamactl server status`",
      "`qualification=<stage>`",
      "`--json` adds `qualificationStage`",
      "`catalogQualificationStages`",
      "this node's catalog and overrides file",
      "never changes routing or the exit code",
      "MCP `llamactl.server.status` adds `qualificationStage`",
    ]) {
      expect(body, needle).toContain(needle);
    }
    expect(body).toMatch(/Ops Chat `llamactl\.server\.status`[^.]*carries no flag\./);
    expect(body).toContain("packages/mcp/test/server-status-qualification-tool.test.ts");
  });

  test("D2 documents both output forms in the server status usage block", () => {
    const src = serverSource();
    const statusStart = src.indexOf("  status [--name <workload>] [--json]");
    const logsStart = src.indexOf("  logs [--name", statusStart);
    expect(statusStart).toBeGreaterThanOrEqual(0);
    expect(logsStart).toBeGreaterThan(statusStart);
    const statusBlock = src.slice(statusStart, logsStart);
    expect(statusBlock).toContain("qualification=<stage>");
    expect(statusBlock).toContain("qualificationStage");
  });

  test("D3 server status resolves the catalog qualification stages", () => {
    expect(serverSource()).toContain("workloadRuntime.catalogQualificationStages(");
  });

  test("D4 MCP server status resolves the catalog qualification stages", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/reads.ts"));
    const start = src.indexOf('"llamactl.server.status"');
    const end = src.indexOf("server.registerTool(", start + 1);
    const block = end === -1 ? src.slice(start) : src.slice(start, end);
    expect(block).toContain("catalogQualificationStages(");
    expect(block).toContain("qualificationStage");
  });
});
