// Pins the generic TSV row helpers in src/schemas.ts (frozename/llamactl#335).
// splitTsvRow/formatTsvRow are the wire format behind the catalog, preset and
// qualification-override tables, so column count, column order and the empty-
// versus-falsy distinction are contract, not implementation detail.

import { describe, expect, test } from "bun:test";

import { formatTsvRow, splitTsvRow } from "../src/schemas.js";

/** A row whose optional columns may be absent from the object entirely. */
type SparseRow = {
  rel: string;
  stage?: string;
  author?: string;
};

/** A row whose columns are present but may hold null or undefined. */
type NullableRow = {
  rel: string;
  stage: string | null;
  author: string | undefined;
};

/** A row carrying falsy-but-meaningful values alongside strings. */
type MixedRow = {
  rel: string;
  attempts: number;
  frozen: boolean;
  reason: string;
};

/** A row with more keys than the field list selects. */
type WideRow = {
  rel: string;
  stage: string;
  owner: string;
};

const sparseFields = ["rel", "stage", "author"] as const satisfies readonly (keyof SparseRow)[];
const nullableFields = ["rel", "stage", "author"] as const;
const mixedFields = ["rel", "attempts", "frozen", "reason"] as const;
const wideFields = ["rel", "stage"] as const satisfies readonly (keyof WideRow)[];

describe("splitTsvRow", () => {
  test("(a) splits a full row on tabs", () => {
    expect(splitTsvRow("rel\tspec\tquant")).toEqual(["rel", "spec", "quant"]);
  });

  test("(b) keeps an empty leading column", () => {
    expect(splitTsvRow("\tspec\tquant")).toEqual(["", "spec", "quant"]);
  });

  test("(c) keeps empty trailing columns", () => {
    expect(splitTsvRow("rel\tspec\t")).toEqual(["rel", "spec", ""]);
    expect(splitTsvRow("rel\t\t")).toEqual(["rel", "", ""]);
  });

  test("(d) keeps empty inner columns", () => {
    expect(splitTsvRow("rel\t\tquant")).toEqual(["rel", "", "quant"]);
  });

  test("(e) does not trim surrounding whitespace", () => {
    expect(splitTsvRow("  rel \t spec\tquant  ")).toEqual(["  rel ", " spec", "quant  "]);
  });

  test("(f) an empty line is one empty column, not zero columns", () => {
    expect(splitTsvRow("")).toEqual([""]);
  });

  test("(g) a lone tab is two empty columns", () => {
    expect(splitTsvRow("\t")).toEqual(["", ""]);
  });

  test("(h) splits on tabs only, never on spaces, commas or newlines", () => {
    expect(splitTsvRow("a b,c\td,e")).toEqual(["a b,c", "d,e"]);
    expect(splitTsvRow("a\nb\tc")).toEqual(["a\nb", "c"]);
    expect(splitTsvRow("a\r\nb")).toEqual(["a\r\nb"]);
  });

  test("(i) column count is always tab count plus one", () => {
    const rows = ["", "\t", "a", "a\t", "\ta", "a\tb\tc\td", " \t\t ", "a\t\t\tb"];
    for (const row of rows) {
      const tabs = (row.match(/\t/g) ?? []).length;
      expect(splitTsvRow(row).length).toBe(tabs + 1);
    }
  });
});

describe("formatTsvRow", () => {
  test("(a) emits columns in field-array order, not key order", () => {
    const row: WideRow = { stage: "applied", rel: "org/model", owner: "aim" };
    expect(formatTsvRow(["stage", "rel"], row)).toBe("applied\torg/model");
    expect(formatTsvRow(["rel", "stage"], row)).toBe("org/model\tapplied");
  });

  test("(b) a missing optional key becomes an empty column", () => {
    const row: SparseRow = { rel: "org/model" };
    expect(formatTsvRow(sparseFields, row)).toBe("org/model\t\t");
  });

  test("(c) a present optional key keeps its value", () => {
    const row: SparseRow = { rel: "org/model", stage: "pin" };
    expect(formatTsvRow(sparseFields, row)).toBe("org/model\tpin\t");
  });

  test("(d) null and undefined both become empty columns", () => {
    const row: NullableRow = { rel: "org/model", stage: null, author: undefined };
    expect(formatTsvRow(nullableFields, row)).toBe("org/model\t\t");
  });

  test("(e) keeps 0, false and the empty string as real values", () => {
    const row: MixedRow = { rel: "org/model", attempts: 0, frozen: false, reason: "" };
    expect(formatTsvRow(mixedFields, row)).toBe("org/model\t0\tfalse\t");
  });

  test("(f) ignores keys that are not in the field list", () => {
    const row: WideRow = { rel: "org/model", stage: "pin", owner: "aim" };
    expect(formatTsvRow(wideFields, row)).toBe("org/model\tpin");
    expect(formatTsvRow(["owner"], row)).toBe("aim");
  });

  test("(g) a single field produces a tab-free row", () => {
    const row: SparseRow = { rel: "org/model" };
    expect(formatTsvRow(["rel"], row)).toBe("org/model");
  });

  test("(h) an empty field list produces an empty row", () => {
    const row: SparseRow = { rel: "org/model", stage: "pin" };
    expect(formatTsvRow([], row)).toBe("");
  });

  test("(i) repeated calls are stable for the same input", () => {
    const row: MixedRow = { rel: "org/model", attempts: 3, frozen: true, reason: "holds" };
    const first = formatTsvRow(mixedFields, row);
    expect(formatTsvRow(mixedFields, row)).toBe(first);
    expect(first.split("\t")).toEqual(["org/model", "3", "true", "holds"]);
  });

  test("(j) splitTsvRow reverses formatTsvRow, empty columns included", () => {
    const row: SparseRow = { rel: "org/model" };
    expect(splitTsvRow(formatTsvRow(sparseFields, row))).toEqual(["org/model", "", ""]);

    const filled: SparseRow = { rel: "org/model", stage: "applied", author: "aim" };
    expect(splitTsvRow(formatTsvRow(sparseFields, filled))).toEqual([
      "org/model",
      "applied",
      "aim",
    ]);
  });
});
