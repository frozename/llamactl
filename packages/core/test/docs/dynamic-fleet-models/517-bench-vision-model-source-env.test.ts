// Part of #517
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(sectionBody(/^### Reading `llamactl bench vision` output and refusals/) ?? "");
const RUNNER = readOrEmpty(join(REPO, "packages/core/src/bench/runner.ts"));

function expectAscending(text: string, needles: readonly string[]): void {
  let previous = -1;
  for (const needle of needles) {
    const at = text.indexOf(needle);
    expect(at, needle).toBeGreaterThanOrEqual(0);
    expect(at, needle).toBeGreaterThan(previous);
    previous = at;
  }
}

describe("#517 bench vision model-source environment documentation", () => {
  test("documents the model-source environment refusals and their scope", () => {
    for (const needle of [
      "`LLAMA_ARG_MODEL_URL`",
      "`LLAMA_ARG_HF_REPO`",
      "`LLAMA_ARG_DOCKER_REPO`",
      "`<name> is set in the environment; llama-mtmd-cli would take its model from it instead of <rel>, the rel the #517 exclusive residency-group gate checks`",
      "never echoed",
      "`LLAMA_ARG_MODEL`",
      "`LLAMA_ARG_MMPROJ_URL`",
      "`llama-bench`",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("documents the model-source refusal between mmproj and reference-image checks", () => {
    expectAscending(S, [
      "`No mmproj sibling found for <rel>; vision bench requires a multimodal projector`",
      "`<name> is set in the environment;",
      "`LOCAL_AI_BENCH_IMAGE=<path>: file not found`",
    ]);
  });

  test("pins the benchVision source order", () => {
    const vision = enclosingBody(RUNNER, "export async function benchVision(");
    expect(vision, "benchVision body").not.toBe("");
    expectAscending(vision, [
      "No mmproj sibling found for ${rel}; vision bench requires a multimodal projector",
      "mtmdModelSourceEnvRefusal(process.env, rel)",
      "image = resolveReferenceImage(resolved);",
    ]);
  });

  test("keeps text preset benching outside the model-source environment gate", () => {
    const preset = enclosingBody(RUNNER, "export async function benchPreset(");
    expect(preset, "benchPreset body").not.toBe("");
    expect(preset).not.toContain("LLAMA_ARG_");
    expect(preset).not.toContain("mtmdModelSourceEnvRefusal");
  });
});
