import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const cli = readOrEmpty(join(REPO, "packages/eval/src/matrix/cli.ts"));
const S = flat(sectionBody(/^### Running the eval matrix for an arm/) ?? "");

describe("#521 matrix duplicate model names documentation", () => {
  test("D1 assertUniqueModelNames pins the duplicate refusal message", () => {
    const body = enclosingBody(cli, "export function assertUniqueModelNames(");
    expect(body.length).toBeGreaterThan(0);
    expect(body).toContain("duplicate model names");
  });

  test("D2 loadModels orders validation, empty-list, quarantine and duplicate checks", () => {
    const body = enclosingBody(cli, "export async function loadModels(");
    const validateAt = body.indexOf(".map(validateModelSpec)");
    const emptyAt = body.indexOf("empty list");
    const quarantineAt = body.indexOf("assertNoQuarantinedModels(models, modelsPath)");
    const duplicateAt = body.indexOf("assertUniqueModelNames(models, modelsPath)");

    for (const index of [validateAt, emptyAt, quarantineAt, duplicateAt]) {
      expect(index).toBeGreaterThanOrEqual(0);
    }
    expect(validateAt).toBeLessThan(emptyAt);
    expect(emptyAt).toBeLessThan(quarantineAt);
    expect(quarantineAt).toBeLessThan(duplicateAt);
  });

  test("D3 the documentation section pins the duplicate-name contract", () => {
    const duplicateNeedle = "`refusing to run models spec <path>: duplicate model names <names>`";
    for (const needle of [
      duplicateNeedle,
      "`assertUniqueModelNames`",
      "keyed by run id and model name",
    ]) {
      expect(S, needle).toContain(needle);
    }

    const quarantineAt = S.indexOf("`refusing to run quarantined models spec <path>`");
    const duplicateAt = S.indexOf(duplicateNeedle);
    const unknownWorkloadAt = S.indexOf("`unknown workload: <name>`");
    expect(duplicateAt).toBeGreaterThan(quarantineAt);
    expect(duplicateAt).toBeLessThan(unknownWorkloadAt);
  });
});
