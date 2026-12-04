// Part of #522: eval perf table cell escaping

import { expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RAW = sectionBody(/^### Reason cells in the eval perf table$/);
const S = flat(RAW ?? "");
const EVAL_PERF = readOrEmpty(join(REPO, "packages/cli/src/commands/eval-perf.ts"));
const MD_CELL = readOrEmpty(join(REPO, "packages/eval/src/matrix/md-cell.ts"));
const EVAL_INDEX = readOrEmpty(join(REPO, "packages/eval/src/index.ts"));

const PINNED = [
  "packages/cli/src/commands/eval-perf.ts",
  "packages/eval/src/matrix/md-cell.ts",
  "packages/eval/src/matrix/store.ts",
  "packages/cli/test/eval-perf-table-md-cell.test.ts",
  "packages/eval/test/md-cell-escaping.test.ts",
] as const;

function citedPackagePaths(): string[] {
  return [...S.matchAll(/`([^`]+)`/g)]
    .map((match) => match[1] ?? "")
    .filter((token) => /^packages\/[\w./-]+\.ts$/.test(token));
}

test("placement follows evidence capture and precedes eval perf flag refusals", () => {
  expect(RAW, "missing section").toBeDefined();

  const lines = doc.split("\n");
  const captureIdx = lines.indexOf("### Capturing evidence for an arm");
  const reasonCellsIdx = lines.indexOf("### Reason cells in the eval perf table");
  const flagRefusalsIdx = lines.indexOf("### Flag refusals for eval perf");

  expect(captureIdx).toBeGreaterThanOrEqual(0);
  expect(reasonCellsIdx).toBeGreaterThan(captureIdx);
  expect(reasonCellsIdx).toBeLessThan(flagRefusalsIdx);
  expect(lines.slice(captureIdx + 1, reasonCellsIdx).some((line) => line.startsWith("## "))).toBe(
    false,
  );
});

test("reason-cell folding, escaping and output scope are documented", () => {
  expect(RAW, "missing section").toBeDefined();

  for (const needle of [
    "`printPerfTable`",
    "`mdCell`",
    "`packages/eval/src/matrix/md-cell.ts`",
    "`@llamactl/eval`",
    "`| metric | status | value | reason |`",
    "`\\|`",
    "`perf.sqlite`",
    "`listPerfRuns`",
    "PR #1134",
    "line break",
    "JSON output does not go through it",
  ]) {
    expect(S, needle).toContain(needle);
  }
});

test("documented mdCell order folds line breaks before escaping", () => {
  expect(RAW, "missing section").toBeDefined();

  const foldPhrase = "`mdCell` first folds every line break (CR/LF, CR or LF)";
  const backslashPhrase = "It then doubles each backslash and escapes each pipe as `\\|`.";
  const orderPhrase = "Because folding runs first, CR/LF bytes are never escaped.";
  const foldIdx = S.indexOf(foldPhrase);
  const backslashIdx = S.indexOf(backslashPhrase);
  const orderIdx = S.indexOf(orderPhrase);
  expect(foldIdx, foldPhrase).toBeGreaterThanOrEqual(0);
  expect(backslashIdx, backslashPhrase).toBeGreaterThanOrEqual(0);
  expect(orderIdx, orderPhrase).toBeGreaterThanOrEqual(0);
  expect(foldIdx).toBeLessThan(backslashIdx);
  expect(backslashIdx).toBeLessThan(orderIdx);
});

test("reason-cell implementation and print ordering are pinned", () => {
  expect(RAW, "missing section").toBeDefined();

  const tableBody = enclosingBody(EVAL_PERF, "function printPerfTable(");
  expect(tableBody).toContain("mdCell(row.metric_name)");
  expect(tableBody).toContain("mdCell(reason)");
  expect(tableBody).toContain("| metric | status | value | reason |");

  const foldNeedle = String.raw`.replaceAll(/[ \t]*(?:\r\n|\r|\n)[ \t]*/g, " ")`;
  const backslashNeedle = String.raw`.replaceAll("\\", "\\\\")`;
  const pipeNeedle = String.raw`.replaceAll("|", "\\|")`;
  const foldIdx = MD_CELL.indexOf(foldNeedle);
  const backslashIdx = MD_CELL.indexOf(backslashNeedle);
  const pipeIdx = MD_CELL.indexOf(pipeNeedle);
  expect(foldIdx).toBeGreaterThanOrEqual(0);
  expect(backslashIdx).toBeGreaterThanOrEqual(0);
  expect(pipeIdx).toBeGreaterThanOrEqual(0);
  expect(foldIdx).toBeLessThan(backslashIdx);
  expect(backslashIdx).toBeLessThan(pipeIdx);

  expect(EVAL_INDEX).toContain('export { mdCell } from "./matrix/md-cell.js";');

  const runBody = enclosingBody(EVAL_PERF, "export async function runEvalPerf(");
  const runnerIdx = runBody.indexOf("await runner(");
  const printIdx = runBody.indexOf(
    "printPerfTable(listPerfRuns(db, { run_id: runId, model_name: resolved.model }))",
  );
  expect(runnerIdx).toBeGreaterThanOrEqual(0);
  expect(printIdx).toBeGreaterThanOrEqual(0);
  expect(runnerIdx).toBeLessThan(printIdx);
});

test("cited source paths are pinned and exist", () => {
  expect(RAW, "missing section").toBeDefined();

  const cited = citedPackagePaths();
  expect(cited.length).toBeGreaterThan(0);
  for (const token of cited) {
    expect(
      PINNED.some((pinned) => pinned === token),
      token,
    ).toBe(true);
  }

  for (const path of PINNED) {
    expect(S, path).toContain(`\`${path}\``);
    expect(existsSync(join(REPO, path)), path).toBe(true);
  }
});
