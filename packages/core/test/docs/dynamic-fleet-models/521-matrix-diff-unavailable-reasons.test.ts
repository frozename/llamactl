import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(sectionBody(/^### Unscored matrix cells for an arm/) ?? "");
const DIFF = readOrEmpty(join(REPO, "packages/eval/src/matrix/diff.ts"));
const LEAF = readOrEmpty(join(REPO, "packages/eval/src/matrix/cell-unavailable-reason.ts"));

describe("#521 matrix diff unavailable reasons", () => {
  test("documents the markdown, json and CSV reason contract", () => {
    for (const needle of [
      "after the table it adds an `Unavailable cells:` block with one `- <model> / <workload>: <reason>` line per unscored cell",
      "omits the block when every cell scored",
      "`--format json` carries the same text as `unavailable_reason` on an unscored cell and omits the key on a scored one",
      "The diff CSV has no reason column",
      "`unscoredCellReason`",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("pins the diff source import, markdown block and raw-column use", () => {
    expect(DIFF).toContain('import { unscoredCellReason } from "./cell-unavailable-reason.js";');
    expect(DIFF).not.toContain('"./report.js"');

    const mdBody = enclosingBody(DIFF, "export function renderMd(cells: Cell[]): string {");
    expect(mdBody).toContain('"Unavailable cells:"');
    expect(DIFF).toContain("per_class_metrics_json");
  });

  test("pins the leaf module export and import-free runtime", () => {
    expect(LEAF.length).toBeGreaterThan(0);
    expect(LEAF).toContain("export function unscoredCellReason(");
    expect(/^import (?!type )/m.test(LEAF)).toBe(false);
  });

  test("guard: existing diff sentences remain documented", () => {
    for (const needle of [
      "renders `unavailable` for the value, tps and p50_ms of an unscored cell",
      "`--format json` keeps the raw numeric fields",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });
});
