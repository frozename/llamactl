// Part of #522: MCP catalog.list qualification flag
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(sectionBody(/^### Qualification flag in the MCP catalog\.list tool/) ?? "");

const readsSrc = readOrEmpty(join(REPO, "packages/mcp/src/tools/reads.ts"));
const sharedSrc = readOrEmpty(join(REPO, "packages/mcp/src/tools/shared.ts"));
const workloadRuntimeSrc = readOrEmpty(join(REPO, "packages/core/src/workloadRuntime.ts"));
const catalogSrc = readOrEmpty(join(REPO, "packages/core/src/catalog.ts"));
const dispatchSrc = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));

function sliceAfter(src: string, startToken: string, endToken: string): string {
  const i = src.indexOf(startToken);
  if (i < 0) return "";
  const j = src.indexOf(endToken, i + startToken.length);
  return src.slice(i, j < 0 ? src.length : j);
}

const reads = sliceAfter(readsSrc, '"llamactl.catalog.list"', "server.registerTool(");
const opsCase = sliceAfter(dispatchSrc, 'case "llamactl.catalog.list":', 'case "');
const routerProc = sliceAfter(routerSrc, "  catalogList: t.procedure", "}),");

describe("#522 MCP catalog.list qualification flag", () => {
  test("T1: the section sits before the exclusive-window runbook", () => {
    const at = doc.indexOf("### Qualification flag in the MCP catalog.list tool");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeGreaterThan(
      doc.indexOf("### Qualification flags in the MCP promotions and bench history tools"),
    );
    expect(at).toBeLessThan(doc.indexOf("## Exclusive-window runbook"));
  });

  test("T2: the tool input scopes catalog.listCatalog rows", () => {
    expect(reads.length).toBeGreaterThan(0);
    for (const needle of [
      "`llamactl.catalog.list`",
      "`packages/mcp/src/tools/reads.ts`",
      "`scope`",
      "`all`",
      "`builtin`",
      "`custom`",
      "no node argument",
      "`catalog.listCatalog`",
      "`packages/core/src/catalog.ts`",
      "builtin rows first",
    ]) {
      expect(S, needle).toContain(needle);
    }

    expect(reads).toContain('.enum(["all", "builtin", "custom"])');
    expect(reads).toContain('.default("all")');
    expect(reads).toContain(
      "catalog.listCatalog(scope).map((entry) => withQualificationStage(entry, stages))",
    );
    expect(catalogSrc).toContain("export function listCatalog(");
  });

  test("T3: the stage map applies catalog, applied, then pin stages", () => {
    expect(reads.length).toBeGreaterThan(0);
    for (const needle of [
      "`catalogQualificationStages`",
      "`packages/core/src/workloadRuntime.ts`",
      "`applied`",
      "`pin`",
      "pin rows win",
    ]) {
      expect(S, needle).toContain(needle);
    }

    expect(reads).toContain("workloadRuntime.catalogQualificationStages(envMod.resolveEnv())");
    const body = enclosingBody(workloadRuntimeSrc, "export function catalogQualificationStages(");
    expect(body.length).toBeGreaterThan(0);
    expect(body).toContain('override.action === "applied"');
    expect(body).toContain('override.action === "pin"');
    const appliedAt = body.indexOf('override.action === "applied"');
    const pinAt = body.indexOf('override.action === "pin"');
    expect(appliedAt).toBeGreaterThanOrEqual(0);
    expect(pinAt).toBeGreaterThanOrEqual(0);
    expect(appliedAt).toBeLessThan(pinAt);
  });

  test("T4: only experimental and degraded rows gain a qualificationStage key", () => {
    expect(reads.length).toBeGreaterThan(0);
    for (const needle of [
      "`withQualificationStage`",
      "`packages/mcp/src/tools/shared.ts`",
      "`qualificationStage`",
      "`experimental`",
      "`degraded`",
      "count and order",
      "unchanged",
    ]) {
      expect(S, needle).toContain(needle);
    }

    const body = enclosingBody(sharedSrc, "export function withQualificationStage<");
    expect(body.length).toBeGreaterThan(0);
    expect(body).toContain('stage === "experimental" || stage === "degraded"');
    expect(body).toContain("{ ...row, qualificationStage: stage }");
    expect(body).toContain(": row;");
    expect(reads).toContain("`qualificationStage`");
  });

  test("T5: MCP rows omit installed and Ops Chat adds the stage after the procedure", () => {
    expect(opsCase.length).toBeGreaterThan(0);
    expect(routerProc.length).toBeGreaterThan(0);
    expect(reads.length).toBeGreaterThan(0);
    for (const needle of [
      "`installed`",
      "Ops Chat",
      "`catalogList`",
      "`packages/remote/src/ops-chat/dispatch.ts`",
      "`packages/remote/src/router.ts`",
      "carries no `qualificationStage`",
    ]) {
      expect(S, needle).toContain(needle);
    }

    expect(opsCase).toContain('caller.catalogList(coerceScope(args["scope"]))');
    expect(opsCase).toContain("stageFlag(stages, row.rel)");
    expect(opsCase).toContain("catalogQualificationStages");
    expect(routerProc).toContain("installed: existsSync(");
    expect(routerProc).not.toContain("qualificationStage");
    expect(reads).not.toContain("installed");
  });

  test("T6: the flag is signal only and coverage is named", () => {
    expect(S).toContain("never changes routing");
    expect(S).toContain("`packages/mcp/test/catalog-list-qualification-tool.test.ts`");
  });

  test("T7: every cited package or docs path exists", () => {
    const paths = new Set(
      [...S.matchAll(/`((?:packages|docs)\/[^`\s]+)`/g)]
        .map((match) => match[1])
        .filter((path): path is string => path !== undefined),
    );
    expect(paths.size).toBeGreaterThanOrEqual(7);
    for (const path of paths) {
      expect(readOrEmpty(join(REPO, path)).length, path).toBeGreaterThan(0);
    }
  });
});
