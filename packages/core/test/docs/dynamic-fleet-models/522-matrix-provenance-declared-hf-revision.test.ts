// Part of #522: matrix provenance declared hf_revision

import { expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RAW = sectionBody(/^### Declared HF revision in matrix provenance$/);
const S = flat(RAW ?? "");
const CLI = readOrEmpty(join(REPO, "packages/eval/src/matrix/cli.ts"));
const RUNNER = readOrEmpty(join(REPO, "packages/eval/src/matrix/runner.ts"));
const TYPES = readOrEmpty(join(REPO, "packages/eval/src/matrix/types.ts"));
const PROVENANCE = readOrEmpty(join(REPO, "packages/eval/src/perf/provenance.ts"));

const PINNED = [
  "packages/eval/src/matrix/cli.ts",
  "packages/eval/src/matrix/runner.ts",
  "packages/eval/src/matrix/types.ts",
  "packages/eval/src/perf/provenance.ts",
  "packages/eval/test/matrix-provenance-declared-hf-revision.test.ts",
] as const;

function citedPackagePaths(): string[] {
  return [...S.matchAll(/`([^`]+)`/g)]
    .map((match) => match[1] ?? "")
    .filter((token) => /^packages\/[\w./-]+\.ts$/.test(token));
}

test("placement follows launch flags in matrix provenance", () => {
  expect(RAW, "missing section").toBeDefined();

  const lines = doc.split("\n");
  const launchFlagsIdx = lines.indexOf("### Launch flags in matrix provenance");
  const declaredIdx = lines.indexOf("### Declared HF revision in matrix provenance");

  expect(launchFlagsIdx).toBeGreaterThanOrEqual(0);
  expect(declaredIdx).toBeGreaterThan(launchFlagsIdx);
  expect(lines.slice(launchFlagsIdx + 1, declaredIdx).some((line) => line.startsWith("## "))).toBe(
    false,
  );
});

test("field validation and refusal ordering are documented and pinned", () => {
  expect(RAW, "missing section").toBeDefined();

  for (const needle of [
    "`hf_revision`",
    "`ModelSpec`",
    "`packages/eval/src/matrix/types.ts`",
    "`loadModels`",
    "`validateModelSpec`",
    "`packages/eval/src/matrix/cli.ts`",
    "`HF_COMMIT_RE`",
    "`packages/eval/src/perf/provenance.ts`",
    "`invalid ModelSpec: hf_revision must be a 40-character lowercase hex commit hash`",
  ]) {
    expect(S, needle).toContain(needle);
  }

  const validateBody = enclosingBody(CLI, "function validateModelSpec(");
  expect(validateBody).toContain('spec["hf_revision"]');
  expect(validateBody).toContain("!HF_COMMIT_RE.test(hfRevision)");
  expect(validateBody).toContain(
    "invalid ModelSpec: hf_revision must be a 40-character lowercase hex commit hash",
  );
  expect(TYPES).toContain("hf_revision?: string;");
  expect(PROVENANCE).toContain("export const HF_COMMIT_RE = /^[0-9a-f]{40}$/;");
  expect(enclosingBody(CLI, "export async function loadModels(")).toContain(
    "map(validateModelSpec)",
  );

  const loadIdx = CLI.indexOf("const models = await loadModels(modelsPath);");
  const dbIdx = CLI.indexOf("const db = new Database(outDb);");
  expect(loadIdx).toBeGreaterThanOrEqual(0);
  expect(dbIdx).toBeGreaterThanOrEqual(0);
  expect(loadIdx).toBeLessThan(dbIdx);
});

test("declared hf_revision precedence over path derivation is documented and pinned", () => {
  expect(RAW, "missing section").toBeDefined();

  for (const needle of [
    "`matrixProvenanceInput`",
    "`packages/eval/src/matrix/runner.ts`",
    "`collectHfRevision`",
    "`snapshots/<rev>/`",
    "`gguf path is not under an HF snapshots/<rev>/ directory`",
    "`no GGUF path supplied; HF revision cannot be derived`",
    "`unavailable (<reason>)`",
    "`## Provenance`",
  ]) {
    expect(S, needle).toContain(needle);
  }

  expect(enclosingBody(RUNNER, "function matrixProvenanceInput(")).toContain(
    "...(model.hf_revision !== undefined ? { hf_revision: model.hf_revision } : {})",
  );

  const collectBody = enclosingBody(PROVENANCE, "function collectHfRevision(");
  const explicitIdx = collectBody.indexOf("draft.hf_revision = explicit;");
  expect(explicitIdx).toBeGreaterThanOrEqual(0);
  expect(explicitIdx).toBeLessThan(collectBody.indexOf("if (gguf === null)"));
  expect(explicitIdx).toBeLessThan(collectBody.indexOf("hfRevisionFromPath(gguf)"));
  expect(collectBody).toContain("no GGUF path supplied; HF revision cannot be derived");
  expect(collectBody).toContain("gguf path is not under an HF snapshots/<rev>/ directory");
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
  expect(S).toContain("`packages/eval/test/matrix-provenance-declared-hf-revision.test.ts`");
});
