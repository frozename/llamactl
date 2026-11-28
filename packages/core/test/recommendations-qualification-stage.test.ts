// RED tests for frozename/llamactl#518: recommendation rows surface
// experimental/degraded qualification signals without changing promotion.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { BUILTIN_CATALOG } from "../src/catalog.js";
import { resolveEnv } from "../src/env.js";
import { writePresetOverride } from "../src/presets.js";
import {
  qualificationOverridesFileFor,
  writeQualificationOverride,
} from "../src/qualification/overrides.js";
import { recommendationsForProfile } from "../src/recommendations.js";
import { mkdirSync, writeFileSync } from "../src/safe-fs.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

const QUAL_OVERRIDES_ENV = "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE";
const BUILTIN_BEST = "gemma-4-31B-it-GGUF/gemma-4-31B-it-UD-Q4_K_XL.gguf";
const EXP_REL = BUILTIN_CATALOG.find((row) => row.qualification?.stage === "experimental")?.rel;

function requireRel(rel: string | undefined, label: string): string {
  expect(rel, label).toBeDefined();
  return rel!;
}

function qualificationStage(row: unknown): unknown {
  return (row as { qualificationStage?: unknown }).qualificationStage;
}

describe("#518 recommendations surface qualificationStage", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let env: NodeJS.ProcessEnv;
  let savedQualEnv: string | undefined;

  beforeEach(() => {
    temp = makeTempRuntime();
    env = envForTemp(temp);
    savedQualEnv = process.env[QUAL_OVERRIDES_ENV];
    Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
  });

  afterEach(() => {
    if (savedQualEnv === undefined) Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
    else process.env[QUAL_OVERRIDES_ENV] = savedQualEnv;
    temp.cleanup();
  });

  function overridesFile(): string {
    return qualificationOverridesFileFor(resolveEnv(env));
  }

  function writeStaleRow(profile: string, preset: string, rel: string): void {
    mkdirSync(temp.runtimeDir, { recursive: true });
    writeFileSync(
      env["LOCAL_AI_PRESET_OVERRIDES_FILE"]!,
      `${profile}\t${preset}\t${rel}\t2026-01-01T00:00:00+0000\n`,
    );
  }

  function bestRow(): unknown {
    const row = recommendationsForProfile("macbook-pro-48g", env).find(
      (candidate) => candidate.target === "best",
    );
    expect(row).toBeDefined();
    return row!;
  }

  test("a pin at experimental flags the builtin best row without changing resolution", () => {
    writeQualificationOverride(overridesFile(), {
      rel: BUILTIN_BEST,
      action: "pin",
      stage: "experimental",
      author: "ops",
      reason: "regressed after promotion",
    });

    const row = bestRow() as { rel: string; promoted: unknown };
    expect(row.rel).toBe(BUILTIN_BEST);
    expect(row.promoted).toBeNull();
    expect(qualificationStage(row)).toBe("experimental");
  });

  test("an applied row at degraded flags the builtin best row", () => {
    writeQualificationOverride(overridesFile(), {
      rel: BUILTIN_BEST,
      action: "applied",
      stage: "degraded",
      author: "ops",
      reason: "health gate demoted it",
    });

    expect(qualificationStage(bestRow())).toBe("degraded");
  });

  test("a degraded pin flags a promoted custom row without skipping it", () => {
    mkdirSync(temp.runtimeDir, { recursive: true });
    writeFileSync(
      env["LOCAL_AI_CUSTOM_CATALOG_FILE"]!,
      "plain-custom\tPlain Custom\tcustomfam\tcustom\tcandidate\tplain-custom/model.gguf\torg/plain-custom\tgguf\n",
    );
    writePresetOverride("macbook-pro-48g", "best", "plain-custom/model.gguf", env);
    writeQualificationOverride(overridesFile(), {
      rel: "plain-custom/model.gguf",
      action: "pin",
      stage: "degraded",
      author: "ops",
      reason: "serving but impaired",
    });

    const row = bestRow() as { rel: string; promoted: unknown };
    expect(row.rel).toBe("plain-custom/model.gguf");
    expect(row.promoted).toBe("file");
    expect(qualificationStage(row)).toBe("degraded");
  });

  test("no overrides file leaves qualificationStage off every row", () => {
    const rows = recommendationsForProfile("macbook-pro-48g", env);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect("qualificationStage" in row, row.target).toBe(false);
    }
  });

  test("pins at production, validated and candidate leave qualificationStage absent", () => {
    for (const stage of ["production", "validated", "candidate"] as const) {
      writeQualificationOverride(overridesFile(), {
        rel: BUILTIN_BEST,
        action: "pin",
        stage,
        author: "ops",
        reason: `held at ${stage}`,
      });
      expect("qualificationStage" in (bestRow() as object), stage).toBe(false);
    }
  });

  test("a skipped experimental file override does not add qualificationStage to the builtin row", () => {
    const expRel = requireRel(EXP_REL, "builtin catalog has an experimental rel");
    writeStaleRow("macbook-pro-48g", "best", expRel);

    const row = bestRow() as { rel: string; promoted: unknown; skippedExperimental?: unknown };
    expect(row.rel).toBe(BUILTIN_BEST);
    expect(row.promoted).toBeNull();
    expect(row.skippedExperimental).toEqual([{ source: "file", rel: expRel }]);
    expect("qualificationStage" in row).toBe(false);
  });
});
