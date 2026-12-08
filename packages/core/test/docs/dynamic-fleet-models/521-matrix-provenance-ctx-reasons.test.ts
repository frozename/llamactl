// Part of #521: matrix provenance context-size reasons

import { expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RAW = sectionBody(/^### Context size in matrix provenance$/);
const S = flat(RAW ?? "");
const DECLARED_HF = flat(sectionBody(/^### Declared HF revision in matrix provenance$/) ?? "");
const RUNNER = readOrEmpty(join(REPO, "packages/eval/src/matrix/runner.ts"));

const NO_POSITIVE_CTX_REASON = "`ModelSpec <name> flags declare no positive --ctx-size/-c`";
const ENGINE_CTX_REASON =
  "`engine <engine> context size is not read from ModelSpec flags; eval parses --ctx-size/-c only for llamacpp and gufo`";
const OMLX_HF_REVISION_REASON =
  "`engine omlx serves an MLX model directory, not a GGUF file; declare hf_revision on the ModelSpec to record it`";

const PINNED = [
  "packages/eval/src/matrix/report.ts",
  "packages/eval/src/matrix/runner.ts",
  "packages/eval/src/matrix/types.ts",
  "packages/eval/src/perf/provenance.ts",
  "packages/eval/test/matrix-engine-provenance.test.ts",
  "packages/eval/test/matrix-provenance-ctx-reasons.test.ts",
  "packages/eval/test/matrix-provenance-ctx-safe-integer.test.ts",
  "packages/eval/test/perf/provenance-ctx-safe-integer.test.ts",
] as const;

function citedPackagePaths(): string[] {
  return [...S.matchAll(/`([^`]+)`/g)]
    .map((match) => match[1] ?? "")
    .filter((token) => /^packages\/[\w./-]+\.ts$/.test(token));
}

test("a: context-size section placement", () => {
  expect(RAW, "missing section").toBeDefined();

  const lines = doc.split("\n");
  const launchFlagsIdx = lines.indexOf("### Launch flags in matrix provenance");
  const contextIdx = lines.indexOf("### Context size in matrix provenance");
  const declaredIdx = lines.indexOf("### Declared HF revision in matrix provenance");

  expect(launchFlagsIdx).toBeGreaterThanOrEqual(0);
  expect(contextIdx).toBeGreaterThan(launchFlagsIdx);
  expect(declaredIdx).toBeGreaterThan(contextIdx);
  expect(lines.slice(launchFlagsIdx + 1, declaredIdx).some((line) => line.startsWith("## "))).toBe(
    false,
  );
});

test("b: context-size section documents the parser, provenance input, and exact reasons", () => {
  expect(RAW, "missing section").toBeDefined();

  for (const needle of [
    "lastCtxSize",
    "ctxUnavailableReason",
    "matrixProvenanceInput",
    "packages/eval/src/matrix/runner.ts",
  ]) {
    expect(S, needle).toContain(needle);
  }
  expect(S).toContain(NO_POSITIVE_CTX_REASON);
  expect(S).toContain(ENGINE_CTX_REASON);
});

test("c: ctxUnavailableReason source contains both documented reason fragments", () => {
  const body = enclosingBody(RUNNER, "function ctxUnavailableReason(");
  expect(body).toContain("flags declare no positive --ctx-size/-c");
  expect(body).toContain("eval parses --ctx-size/-c only for llamacpp and gufo");
});

test("d: declared hf revision section documents the omlx declaration reason", () => {
  expect(DECLARED_HF).toContain(OMLX_HF_REVISION_REASON);
  expect(enclosingBody(RUNNER, "function matrixProvenanceInput(")).toContain(
    "declare hf_revision on the ModelSpec to record it",
  );
});

test("e: cited package source paths are pinned and exist", () => {
  const cited = citedPackagePaths();
  expect(cited.length).toBeGreaterThan(0);
  expect(RAW, "missing section").toBeDefined();
  for (const token of cited) {
    expect(
      PINNED.some((pinned) => pinned === token),
      token,
    ).toBe(true);
    expect(existsSync(join(REPO, token)), token).toBe(true);
  }
  for (const path of PINNED) {
    expect(existsSync(join(REPO, path)), path).toBe(true);
  }
});
