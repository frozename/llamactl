// Part of #522: recommendations qualification suffix
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { resolveEnv } from "../../../src/env.js";
import {
  qualificationOverridesFileFor,
  writeQualificationOverride,
} from "../../../src/qualification/overrides.js";
import { recommendationsForProfile } from "../../../src/recommendations.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const Q = flat(sectionBody(/^## Qualification and promotion/) ?? "");
const QUAL_OVERRIDES_ENV = "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE";

describe("#522 recommendations qualification suffix", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let env: NodeJS.ProcessEnv;
  let savedQualificationOverridesFile: string | undefined;

  beforeEach(() => {
    temp = makeTempRuntime();
    env = envForTemp(temp);
    env["HOME"] = temp.devStorage;
    savedQualificationOverridesFile = process.env[QUAL_OVERRIDES_ENV];
    Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
  });

  afterEach(() => {
    if (savedQualificationOverridesFile === undefined) {
      Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
    } else {
      process.env[QUAL_OVERRIDES_ENV] = savedQualificationOverridesFile;
    }
    temp.cleanup();
  });

  function overridesFile(): string {
    return qualificationOverridesFileFor(resolveEnv(env));
  }

  function rowForTarget(
    rows: ReturnType<typeof recommendationsForProfile>,
    target: string,
  ): ReturnType<typeof recommendationsForProfile>[number] {
    const row = rows.find((candidate) => candidate.target === target);
    expect(row).toBeDefined();
    return row!;
  }

  test("documents the qualificationStage row field", () => {
    for (const needle of [
      "`recommendationsForProfile` sets `qualificationStage`",
      "`catalogQualificationStages`",
      "`experimental` or `degraded`",
      "omits the key",
    ]) {
      expect(Q, needle).toContain(needle);
    }

    const body = enclosingBody(
      readOrEmpty(join(REPO, "packages/core/src/recommendations.ts")),
      "export function recommendationsForProfile(",
    );
    expect(body).toContain("catalogQualificationStages");
    expect(body).toContain("qualificationStageField");
    expect(readOrEmpty(join(REPO, "packages/core/src/workloadRuntime.ts"))).toContain(
      "export function catalogQualificationStages",
    );
  });

  test("a pin or applied row flags the row without changing resolution", () => {
    for (const needle of ["signal only"]) {
      expect(Q, needle).toContain(needle);
    }

    const base = recommendationsForProfile("macbook-pro-48g", env);
    const baseBest = rowForTarget(base, "best");
    expect("qualificationStage" in baseBest).toBe(false);

    writeQualificationOverride(overridesFile(), {
      rel: baseBest.rel,
      action: "pin",
      stage: "degraded",
      author: "ops",
      reason: "doc test",
    });

    const pinnedBest = rowForTarget(recommendationsForProfile("macbook-pro-48g", env), "best");
    expect(pinnedBest.rel).toBe(baseBest.rel);
    expect(pinnedBest.promoted).toBeNull();
    expect(pinnedBest.qualificationStage).toBe("degraded");

    writeQualificationOverride(overridesFile(), {
      rel: baseBest.rel,
      action: "pin",
      stage: "validated",
      author: "ops",
      reason: "doc test",
    });

    const validatedBest = rowForTarget(recommendationsForProfile("macbook-pro-48g", env), "best");
    expect(validatedBest.rel).toBe(baseBest.rel);
    expect("qualificationStage" in validatedBest).toBe(false);
  });

  test("qwen rows carry the field too", () => {
    for (const needle of ["including the `qwen` and `qwen27` rows"]) {
      expect(Q, needle).toContain(needle);
    }

    const qwen = rowForTarget(recommendationsForProfile("macbook-pro-48g", env), "qwen");
    writeQualificationOverride(overridesFile(), {
      rel: qwen.rel,
      action: "pin",
      stage: "experimental",
      author: "ops",
      reason: "doc test",
    });

    const pinnedQwen = rowForTarget(recommendationsForProfile("macbook-pro-48g", env), "qwen");
    expect(pinnedQwen.qualificationStage).toBe("experimental");
  });

  test("documents the CLI suffix and its order", () => {
    for (const needle of [
      "`llamactl recommendations`",
      "` qualification=<stage>`",
      "after the `promoted=` and `skipped-experimental=` notes",
    ]) {
      expect(Q, needle).toContain(needle);
    }

    const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/recommendations.ts"));
    expect(cli.indexOf("${promotedNote}${skippedNote}${qualificationNote}")).toBeGreaterThanOrEqual(
      0,
    );
    expect(cli).toContain("qualification=experimental");
  });

  test("documents --node sourcing", () => {
    for (const needle of [
      "`--node`",
      "`packages/remote/src/router.ts`",
      "that node's catalog and qualification overrides file",
    ]) {
      expect(Q, needle).toContain(needle);
    }

    expect(readOrEmpty(join(REPO, "packages/remote/src/router.ts"))).toContain(
      "recommendations.recommendationsWithHf",
    );
  });
});
