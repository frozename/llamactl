// Part of #521

import { expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RUNNER = readOrEmpty(join(REPO, "packages/eval/src/matrix/runner.ts"));
const PROVENANCE = readOrEmpty(join(REPO, "packages/eval/src/perf/provenance.ts"));
const S = flat(sectionBody(/^### Context size in matrix provenance$/) ?? "");

test("a: positiveIntOrNull source rejects unsafe integers", () => {
  const body = enclosingBody(RUNNER, "function positiveIntOrNull(");
  expect(body).toContain("Number.isSafeInteger(");
});

test("b: collectCtx source names a supplied non-safe context size", () => {
  const body = enclosingBody(PROVENANCE, "function collectCtx(");
  expect(body).toContain("Number.isSafeInteger(");
  expect(body).toContain("is not a positive safe integer");
});

test("c: context-size section documents positive-safe-integer ctx handling", () => {
  for (const needle of [
    "positive safe integer",
    "`context size <value> is not a positive safe integer`",
    "`collectEvalProvenance`",
    "packages/eval/src/perf/provenance.ts",
  ]) {
    expect(S, needle).toContain(needle);
  }
});
