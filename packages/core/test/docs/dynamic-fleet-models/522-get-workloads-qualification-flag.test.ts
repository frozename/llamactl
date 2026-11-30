// Part of #522: get workloads qualification flag
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RAW = sectionBody(/^### Reading the qualification flag in get workloads$/);
const S = flat(RAW ?? "");
const WORKLOAD = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));

const PINNED = [
  "packages/cli/src/commands/workload.ts",
  "packages/core/src/workloadRuntime.ts",
  "packages/mcp/src/tools/reads.ts",
  "packages/cli/test/workload-get-qualification.test.ts",
  "packages/cli/test/workload-describe-qualification.test.ts",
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

describe("#522 get workloads qualification flag", () => {
  test("the section sits between candidate test/workload.list and demotion", () => {
    expect(RAW, "missing section").toBeDefined();

    const at = doc.indexOf("### Reading the qualification flag in get workloads");
    expect(at, "after candidate test and workload.list").toBeGreaterThan(
      doc.indexOf("### Reading the qualification flag in candidate test and workload.list"),
    );
    expect(at, "before demotion").toBeLessThan(doc.indexOf("### Demotion"));
  });

  test("json rows carry the stage for model runs and hosted models", () => {
    expect(RAW, "missing section").toBeDefined();
    expectDocNeedles([
      "`llamactl get workloads`",
      "`--json`",
      "`qualificationStage`",
      "`experimental`",
      "`degraded`",
      "`catalogQualificationStages`",
      "`packages/core/src/workloadRuntime.ts`",
      "`stageFlag`",
      "`packages/cli/src/commands/workload.ts`",
      "`hostedModels[0]`",
      "`spec.target.value`",
      "`llamactl.workload.list`",
      "byte-identical",
    ]);

    const stage = enclosingBody(WORKLOAD, "function stageFlag(");
    expect(stage).toContain(
      'stage === "experimental" || stage === "degraded" ? { qualificationStage: stage } : {}',
    );

    const runGet = enclosingBody(WORKLOAD, "export async function runGet(");
    expect(runGet).toContain("const stages = catalogQualificationStages(resolveEnv());");
    expect(runGet).toContain("...stageFlag(stages, row.rel)");
    expect(runGet).toContain('...stageFlag(stages, manifest.spec.hostedModels[0]?.rel ?? "")');

    const inspect = enclosingBody(WORKLOAD, "async function inspect(");
    expect(inspect).toContain("rel: desired,");
    expect(inspect).toContain("const desired = manifest.spec.target.value;");
  });

  test("text output keeps table lines stable and appends ordered qualification notes", () => {
    expect(RAW, "missing section").toBeDefined();
    expectDocNeedles([
      "`qualification: <kind>/<name> is experimental (served only on an exact model pin)`",
      "`qualification: <kind>/<name> is degraded (served but ranked behind healthy routes)`",
      "`unreachable:`",
      "`No workloads registered.`",
      "`writeQualificationNotes`",
    ]);

    const notes = enclosingBody(WORKLOAD, "function writeQualificationNotes(");
    expect(notes).toContain(
      "`qualification: ${r.kind}/${r.name} is experimental (served only on an exact model pin)\\n`",
    );
    expect(notes).toContain(
      "`qualification: ${r.kind}/${r.name} is degraded (served but ranked behind healthy routes)\\n`",
    );

    const runGet = enclosingBody(WORKLOAD, "export async function runGet(");
    const unreachableAt = runGet.indexOf("writeUnreachableNotes(rows);");
    const emptyAt = runGet.indexOf('process.stdout.write("No workloads registered.\\n");');
    const qualificationAt = runGet.indexOf("writeQualificationNotes(rows);");
    expect(unreachableAt).toBeGreaterThanOrEqual(0);
    expect(emptyAt).toBeGreaterThanOrEqual(0);
    expect(qualificationAt).toBeGreaterThanOrEqual(0);
    expect(unreachableAt).toBeLessThan(qualificationAt);
    expect(emptyAt).toBeLessThan(qualificationAt);
  });

  test("the flag is scoped to this node's catalog and never changes routing", () => {
    expect(RAW, "missing section").toBeDefined();
    expectDocNeedles([
      "this node's catalog",
      "`llamactl describe workload` carries the same flag",
      "`Qualification: <stage> (<detail>)`",
      "`writeQualificationLine`",
      "`--json` adds `qualificationStage`",
      "never changes routing",
      "`get workloads --help`",
      "`describe workload --help`",
    ]);
    expect(S).not.toContain("`llamactl describe workload` carries no flag");

    // describe workload carries the flag (PR #1143); removing it again must fail here.
    const describeWorkload = enclosingBody(WORKLOAD, "async function runDescribeWorkload(");
    const describeModelHost = enclosingBody(WORKLOAD, "async function runDescribeModelHost(");
    expect(describeWorkload).not.toBe("");
    expect(describeModelHost).not.toBe("");
    expect(describeWorkload).toContain(
      "const flag = stageFlag(catalogQualificationStages(resolveEnv()), manifest.spec.target.value);",
    );
    expect(describeWorkload).toContain(
      "JSON.stringify({ manifest, liveStatus, ...flag }, null, 2)",
    );
    expect(describeWorkload).toContain("writeQualificationLine(flag.qualificationStage);");
    expect(describeModelHost).toContain(
      'const flag = stageFlag(catalogQualificationStages(resolveEnv()), spec.hostedModels[0]?.rel ?? "");',
    );
    expect(describeModelHost).toContain("{ manifest, liveStatus, controllerHistory, ...flag }");
    expect(describeModelHost).toContain("{ manifest, liveStatus, ...flag }");
    expect(describeModelHost).toContain("writeQualificationLine(flag.qualificationStage);");

    const line = enclosingBody(WORKLOAD, "function writeQualificationLine(");
    expect(line).toContain("if (stage === undefined) return;");
    expect(line).toContain('"served only on an exact model pin"');
    expect(line).toContain('"served but ranked behind healthy routes"');
    expect(line).toContain("`Qualification: ${stage} (${detail})\\n`");

    // Signal only: neither describe path touches routing state or the exit code.
    for (const body of [describeWorkload, describeModelHost, line]) {
      expect(body).not.toContain("writeQualificationOverride(");
      expect(body).not.toContain("writeAppliedStage(");
      expect(body).not.toContain("process.exitCode");
    }
    expect(WORKLOAD).toContain(
      "carries qualificationStage. The stage is read from this node's catalog and",
    );
    expect(WORKLOAD).toContain(
      "and --json carries qualificationStage. The stage is read from this node's\ncatalog and qualification overrides file.",
    );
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
