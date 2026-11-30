// Part of #522: candidate test compare and MCP workload.list qualification flag
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(
  sectionBody(/^### Reading the qualification flag in candidate test and workload\.list/) ?? "",
);
const CANDIDATE = readOrEmpty(join(REPO, "packages/cli/src/commands/candidate.ts"));
const BENCH = readOrEmpty(join(REPO, "packages/cli/src/commands/bench.ts"));
const READS = readOrEmpty(join(REPO, "packages/mcp/src/tools/reads.ts"));
const SHARED = readOrEmpty(join(REPO, "packages/mcp/src/tools/shared.ts"));

const PINNED = [
  "packages/cli/src/commands/candidate.ts",
  "packages/cli/src/commands/bench.ts",
  "packages/cli/test/candidate-compare-qualification.test.ts",
  "packages/core/src/bench/compare.ts",
  "packages/core/src/candidateTest.ts",
  "packages/core/src/workloadRuntime.ts",
  "packages/mcp/src/tools/reads.ts",
  "packages/mcp/src/tools/shared.ts",
  "packages/mcp/test/workload-list-qualification-tool.test.ts",
  "packages/remote/src/router.ts",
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

describe("#522 candidate test and workload.list qualification flag", () => {
  test("candidate test table appends the qualification flag to tuned rows", () => {
    expectDocNeedles([
      "`llamactl candidate test <hf-repo> [gguf-file] [profile]`",
      "` qualification=<stage>`",
      "after `model=<rel>`",
      "`formatCandidateCompareTable`",
      "`packages/cli/src/commands/candidate.ts`",
      "`qualificationSuffix`",
      "`packages/cli/src/commands/bench.ts`",
      "tuned rows only",
      "`missing_benchmarks:`",
      "`vision=`",
    ]);

    const body = enclosingBody(CANDIDATE, "export function formatCandidateCompareTable(");
    expect(body).toContain("${qualificationSuffix(row)}");
    expect(body).toContain("if (!row.tuned) continue;");
    expect(CANDIDATE).toContain(
      'import { benchLaunchRefusal, qualificationSuffix } from "./bench.js";',
    );
    expect(BENCH).toContain("export function qualificationSuffix(");
    expect(BENCH).toContain(
      'return stage === "experimental" || stage === "degraded" ? stage : null;',
    );
  });

  test("candidate test json and remote paths carry every compare stage", () => {
    expectDocNeedles([
      "`--json`",
      "`benchCompare`",
      "`packages/core/src/bench/compare.ts`",
      "every stage",
      "`candidateTestRun`",
      "`packages/remote/src/router.ts`",
    ]);

    expect(readOrEmpty(join(REPO, "packages/core/src/candidateTest.ts"))).toContain(
      'benchCompare({ classFilter: entry?.class ?? "all", scopeFilter: "all" }, env)',
    );
    expect(readOrEmpty(join(REPO, "packages/remote/src/router.ts"))).toContain(
      "candidateTestRun: t.procedure",
    );
  });

  test("mcp workload.list adds the stage without changing stable rows or order", () => {
    expectDocNeedles([
      "`llamactl.workload.list`",
      "`packages/mcp/src/tools/reads.ts`",
      "`withQualificationStage`",
      "`packages/mcp/src/tools/shared.ts`",
      "`catalogQualificationStages`",
      "`packages/core/src/workloadRuntime.ts`",
      "`qualificationStage`",
      "`hostedModels[0]`",
      "byte-identical",
      "sorted by `name`",
    ]);

    expect(SHARED).toContain("export function withQualificationStage<");
    expect(SHARED).toContain('return stage === "experimental" || stage === "degraded"');
    expect(READS).toContain('import { withQualificationStage } from "./shared.js";');
    expect(READS).toContain("workloadRuntime.catalogQualificationStages(envMod.resolveEnv())");
    expect(READS).toContain('rel: h.spec.hostedModels[0]?.rel ?? ""');
    expect(READS).toContain(".map((row) => withQualificationStage(row, stages));");

    const sort = ".sort((a, b) => a.name.localeCompare(b.name))";
    const map = ".map((row) => withQualificationStage(row, stages));";
    expect(READS).toContain(sort);
    expect(READS.indexOf(sort)).toBeLessThan(READS.indexOf(map));
  });

  test("the flag is a current signal only and every cited path is pinned", () => {
    expectDocNeedles(["never changes routing", "current stage"]);

    for (const path of [
      "packages/cli/test/candidate-compare-qualification.test.ts",
      "packages/mcp/test/workload-list-qualification-tool.test.ts",
    ]) {
      expect(S, path).toContain(`\`${path}\``);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }

    for (const path of citedPackagePaths()) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
      expect(
        PINNED.some((pinned) => pinned === path),
        path,
      ).toBe(true);
    }
  });
});
