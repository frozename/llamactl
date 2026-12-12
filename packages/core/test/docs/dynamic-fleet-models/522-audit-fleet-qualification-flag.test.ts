// Part of #522: audit-fleet runbook qualification flag
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RAW = sectionBody(/^### Reading the qualification flag in the audit-fleet runbook$/);
const S = flat(RAW ?? "");
const AUDIT = readOrEmpty(join(REPO, "packages/agents/src/runbooks/audit-fleet.ts"));
const RUNBOOK_CLI = readOrEmpty(join(REPO, "packages/cli/src/commands/runbook.ts"));

const PINNED = [
  "packages/cli/src/commands/runbook.ts",
  "packages/agents/src/runbooks/audit-fleet.ts",
  "packages/mcp/src/tools/reads.ts",
  "packages/mcp/src/tools/shared.ts",
  "packages/core/src/presets.ts",
  "packages/core/src/bench/compare.ts",
  "packages/agents/test/audit-fleet-qualification.test.ts",
] as const;

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
  }
}

function citedPackagePaths(): string[] {
  return [...S.matchAll(/`([^`]+)`/g)].flatMap((match) => {
    const token = match[1] ?? "";
    return /^packages\/[\w./-]+\.ts$/.test(token) ? [token] : [];
  });
}

describe("#522 audit-fleet runbook qualification flag", () => {
  test("the section sits between MCP catalog.list and the exclusive-window runbook", () => {
    expect(RAW, "missing section").toBeDefined();

    const at = doc.indexOf("### Reading the qualification flag in the audit-fleet runbook");
    expect(at, "after MCP catalog.list").toBeGreaterThan(
      doc.indexOf("### Qualification flag in the MCP catalog.list tool"),
    );
    expect(at, "before exclusive-window runbook").toBeLessThan(
      doc.indexOf("## Exclusive-window runbook"),
    );
  });

  test("the runbook invokes fleet reads in order and the CLI prints pretty JSON", () => {
    expect(RAW, "missing section").toBeDefined();
    expectDocNeedles([
      "`llamactl runbook run audit-fleet`",
      "`llamactl.node.ls`",
      "`llamactl.promotions.list`",
      "`llamactl.workload.list`",
      "`llamactl.server.status`",
      "`llamactl.bench.compare`",
      '`classFilter: "all"`',
      '`scopeFilter: "all"`',
      "pretty JSON",
      "no stage lookup of its own",
    ]);

    const calls = [
      "llamactl.node.ls",
      "llamactl.promotions.list",
      "llamactl.workload.list",
      "llamactl.server.status",
      "llamactl.bench.compare",
    ];
    let previous = -1;
    for (const call of calls) {
      const at = AUDIT.indexOf(`name: "${call}"`);
      expect(at, call).toBeGreaterThan(previous);
      previous = at;
    }

    const orderSentence = "The runbook calls the fleet reads in a fixed order:";
    const orderStart = S.indexOf(orderSentence);
    expect(orderStart, orderSentence).toBeGreaterThanOrEqual(0);
    const orderText = S.slice(orderStart, S.indexOf("with `classFilter", orderStart));
    let docPrevious = -1;
    for (const call of calls) {
      const at = orderText.indexOf(`\`${call}\``);
      expect(at, `doc order: ${call}`).toBeGreaterThan(docPrevious);
      docPrevious = at;
    }
    expect(AUDIT).toContain('arguments: { classFilter: "all", scopeFilter: "all" }');

    expect(RUNBOOK_CLI).toContain('process.stdout.write(JSON.stringify(result, null, 2) + "\\n");');
    expect(RUNBOOK_CLI).toContain("return result.ok ? 0 : 1;");
  });

  test("only experimental and degraded stages are flagged", () => {
    expect(RAW, "missing section").toBeDefined();
    expectDocNeedles([
      "`routingFlag`",
      "`qualificationStage`",
      "`experimental`",
      "`degraded`",
      "`installedAndBenched`",
      "`validated`",
      "`benchCompare`",
      "There `routingFlag` keeps only `experimental` and `degraded`.",
    ]);

    const flag = enclosingBody(AUDIT, "function routingFlag(");
    expect(flag).toContain(
      'return stage === "experimental" || stage === "degraded" ? stage : null;',
    );
    expect(AUDIT).toContain("...(flag !== null ? { qualificationStage: flag } : {}),");
    expect(AUDIT).toContain(
      '(r) => r.installed && r.tuned && Number.parseFloat(r.tuned.gen_tps ?? "0") > 0,',
    );
  });

  test("step results and the summary pass through without changing routing", () => {
    expect(RAW, "missing section").toBeDefined();
    expectDocNeedles([
      "`inspected`",
      "`count`",
      "`summary.promotions`",
      "`summary.workloads`",
      "`flagPromotionStages`",
      "`withQualificationStage`",
      "`audit-fleet: <n> nodes, <n> promotions, <n> workloads, <n> benched models`",
      "The `llamactl.workload.list` step result is `count`, `experimental` and `degraded`",
      "never changes routing",
    ]);

    expect(AUDIT).toContain("count: workloads.count,");
    expect(AUDIT).toContain("workloads: workloads.workloads,");
    expect(AUDIT).toContain(
      'experimental: benchStages.filter((stage) => stage === "experimental").length,',
    );
    expect(AUDIT).toContain(
      'experimental: workloadStages.filter((stage) => stage === "experimental").length,',
    );
    expect(AUDIT).toContain(
      'degraded: workloadStages.filter((stage) => stage === "degraded").length,',
    );
    expect(S).not.toContain("step result is `{ count }` only");
    expect(AUDIT).not.toContain("catalogQualificationStages");
    expect(AUDIT).not.toContain("writeQualificationOverride(");
    expect(AUDIT).not.toContain("writeAppliedStage(");
    expect(AUDIT).not.toContain("@llamactl/core");
  });

  test("every cited package path is pinned and exists", () => {
    expect(RAW, "missing section").toBeDefined();

    const cited = [...new Set(citedPackagePaths())];
    expect(cited.length).toBeGreaterThan(0);
    for (const path of cited) {
      expect(
        PINNED.some((pinned) => pinned === path),
        path,
      ).toBe(true);
    }

    for (const path of PINNED) {
      expect(S, path).toContain(`\`${path}\``);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
