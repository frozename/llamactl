// Part of #522: matrix diff output, arguments and exit codes
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const src = readOrEmpty(join(REPO, "packages/eval/src/matrix/diff.ts"));
const evalCli = readOrEmpty(join(REPO, "packages/cli/src/commands/eval.ts"));
const mdCellSrc = readOrEmpty(join(REPO, "packages/eval/src/matrix/md-cell.ts"));
const sec = flat(sectionBody(/^### Reading matrix diff output, arguments and exit codes$/) ?? "");

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

describe("#522 matrix diff output, arguments and exit codes documentation", () => {
  test("M1 placement", () => {
    const lines = doc.split("\n");
    const headingAt = lines.indexOf("### Reading matrix diff output, arguments and exit codes");
    const strictFlagsAt = lines.indexOf("### Matrix diff flag refusals");
    const provenanceAt = lines.indexOf("### Provenance in a matrix report");

    expect(strictFlagsAt).toBeGreaterThanOrEqual(0);
    expect(provenanceAt).toBeGreaterThanOrEqual(0);
    expect(headingAt).toBeGreaterThanOrEqual(0);
    expect(headingAt).toBeGreaterThan(strictFlagsAt);
    expect(headingAt).toBeLessThan(provenanceAt);
    expect(
      lines.slice(strictFlagsAt + 1, provenanceAt).some((line) => line.startsWith("## ")),
    ).toBe(false);
  });

  test("M2 source anchors", () => {
    expectNeedles(enclosingBody(src, "export function main("), [
      "diff: db not found at ",
      "diff: no cells matched the filter\\n",
      "return 2;",
      "{ readonly: true }",
      "process.stderr.write(`diff: ${(err as Error).message}\\n`)",
    ]);

    expectNeedles(enclosingBody(src, "export function parseArgs("), [
      '"packages/eval/results/matrix.db"',
      '?? "md"',
      ".map((s) => s.trim())",
      ".filter(Boolean)",
    ]);

    expectNeedles(enclosingBody(src, "export function loadCells("), [
      "ORDER BY started_at DESC",
      "IN (",
    ]);
    expect(enclosingBody(src, "export function renderMd(")).toContain(
      "| Workload | Model | n | Metric | Value | tps | p50_ms | err |",
    );
    expect(enclosingBody(src, "export function renderCsv(")).toContain(
      "workload,model,n,metric,value,tps,p50_ms,errors,run_id,started_at",
    );
    expect(enclosingBody(src, "function csvField(")).toContain("replaceAll('\"', '\"\"')");
    expect(enclosingBody(src, "export function renderJson(")).toContain(
      "JSON.stringify(cells, null, 2)",
    );

    expect(src).toContain("return Number.isFinite(n) ? n.toFixed(digits) : String(n);");
    expectNeedles(src, [
      "fmt(c.primary_metric_value, 4)",
      "fmt(c.throughput_tps, 2)",
      "fmt(c.latency_p50_ms, 0)",
    ]);
    expect(src).not.toContain("--help");

    expectNeedles(evalCli, [
      'case "run":',
      'case "report":',
      'case "leaderboard":',
      'case "perf":',
      'case "perf-diff":',
    ]);
    expect(evalCli).not.toContain("matrix/diff");
    expect(mdCellSrc).toContain("export function mdCell(");
  });

  test("M3 doc needles", () => {
    expect(sec.length).toBeGreaterThan(0);
    expectNeedles(sec, [
      "Part of #522",
      "`bun packages/eval/src/matrix/diff.ts [--db <path>] [--models <m1,m2,...>] [--workloads <w1,w2,...>] [--format md|csv|json] [--all-runs]`",
      "`packages/eval/results/matrix.db`",
      "relative to the working directory",
      "read-only",
      "`--format` defaults to `md`",
      "`diff: --format must be md|csv|json, got: <value>`",
      "`diff: db not found at <path>`",
      "`diff: no cells matched the filter`",
      "exits 2",
      "never exits 3",
      "`diff: unknown flag '--help'`",
      "`run`, `report`, `leaderboard`, `perf` and `perf-diff`",
      "`| Workload | Model | n | Metric | Value | tps | p50_ms | err |`",
      "`workload,model,n,metric,value,tps,p50_ms,errors,run_id,started_at`",
      "`JSON.stringify(cells, null, 2)`",
      "four decimals",
      "two decimals",
      "no decimals",
      "`mdCell` (`packages/eval/src/matrix/md-cell.ts`)",
      "(`main`, `packages/eval/src/matrix/diff.ts`)",
      "(`csvField`, `packages/eval/src/matrix/diff.ts`)",
      "newest `started_at` first",
    ]);
  });

  test("M4 cited paths", () => {
    const paths = [
      ...new Set(
        [...sec.matchAll(/`(packages\/[^`]+\.ts)`/g)]
          .map((match) => match[1])
          .filter((path): path is string => path !== undefined),
      ),
    ].sort();

    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
    for (const required of [
      "packages/eval/src/matrix/diff.ts",
      "packages/eval/src/matrix/md-cell.ts",
      "packages/cli/src/commands/eval.ts",
    ]) {
      expect(paths, required).toContain(required);
    }
  });
});
