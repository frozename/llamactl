// Part of #522: catalog promotions qualification suffix
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";

import type { QualificationStage } from "../../../src/qualification/stages.js";
import type { PresetOverride } from "../../../src/schemas.js";

import { resolveEnv } from "../../../src/env.js";
import { formatPromotionsList } from "../../../src/presets.js";
import {
  type QualificationOverrideAction,
  qualificationOverridesFileFor,
  writeQualificationOverride,
} from "../../../src/qualification/overrides.js";
import { mkdirSync, writeFileSync } from "../../../src/safe-fs.js";
import { catalogQualificationStages, customCatalogFileFor } from "../../../src/workloadRuntime.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Rolling back a promotion or a pulled candidate/);
const QUALIFICATION_OVERRIDES_ENV = "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE";
const REL = "Acme-GGUF/acme.gguf";
const row: PresetOverride = {
  profile: "balanced",
  preset: "fast",
  rel: REL,
  updated_at: "2026-11-28T00:00:00+0000",
};
const plain =
  "profile=balanced preset=fast model=Acme-GGUF/acme.gguf updated_at=2026-11-28T00:00:00+0000";

const cliCatalogSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/catalog.ts"));
const corePresetsSrc = readOrEmpty(join(REPO, "packages/core/src/presets.ts"));
const workloadRuntimeSrc = readOrEmpty(join(REPO, "packages/core/src/workloadRuntime.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

describe("#522 catalog promotions qualification suffix", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let env: NodeJS.ProcessEnv;
  let savedQualificationOverridesFile: string | undefined;

  beforeEach(() => {
    temp = makeTempRuntime();
    env = envForTemp(temp);
    env["HOME"] = temp.devStorage;
    savedQualificationOverridesFile = process.env[QUALIFICATION_OVERRIDES_ENV];
    Reflect.deleteProperty(process.env, QUALIFICATION_OVERRIDES_ENV);
  });

  afterEach(() => {
    if (savedQualificationOverridesFile === undefined) {
      Reflect.deleteProperty(process.env, QUALIFICATION_OVERRIDES_ENV);
    } else {
      process.env[QUALIFICATION_OVERRIDES_ENV] = savedQualificationOverridesFile;
    }
    temp.cleanup();
  });

  function pin(action: QualificationOverrideAction, stage: QualificationStage): void {
    writeQualificationOverride(qualificationOverridesFileFor(resolveEnv(env)), {
      rel: REL,
      action,
      stage,
      author: "ops",
      reason: "doc test",
    });
  }

  function seedCatalogStage(stage: QualificationStage): void {
    const file = customCatalogFileFor(resolveEnv(env));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `acme\tacme label\texp\tcustom\tcustom\t${REL}\torg/acme\tgguf\t{"qualification":{"stage":"${stage}"}}\n`,
    );
  }

  function listed(): string {
    return formatPromotionsList([row], catalogQualificationStages(resolveEnv(env)));
  }

  test("T1: documents the suffix and its source", () => {
    for (const needle of [
      "the line ends with ` qualification=experimental` or ` qualification=degraded`",
      "(Part of #518)",
      "passes the `catalogQualificationStages` map (`packages/core/src/workloadRuntime.ts`) to `formatPromotionsList`",
    ]) {
      expect(section(), needle).toContain(needle);
    }

    const runPromotions = enclosingBody(cliCatalogSrc, "async function runPromotions(");
    expect(runPromotions, "runPromotions signature").not.toBe("");
    expect(runPromotions).toContain("workloadRuntime.catalogQualificationStages(resolved)");
    expect(runPromotions).toContain("presets.formatPromotionsList(rows, stages)");
    expect(workloadRuntimeSrc).toContain("export function catalogQualificationStages");
    expect(corePresetsSrc).toContain("export function formatPromotionsList(");
  });

  test("T2: an experimental or degraded pin flags the line", () => {
    for (const needle of [
      "An `experimental` promotion is inert",
      "reports it on `skippedExperimental`; a `degraded` one is still served, but demoted",
    ]) {
      expect(section(), needle).toContain(needle);
    }

    pin("pin", "experimental");
    expect(listed()).toBe(`${plain} qualification=experimental`);

    pin("pin", "degraded");
    expect(listed()).toBe(`${plain} qualification=degraded`);
  });

  test("T3: other stages, unmapped rels and no map print the unflagged line", () => {
    for (const needle of [
      "Any other stage, or a rel with no stage, prints the unflagged line",
      "is an operator signal only and never changes resolution",
    ]) {
      expect(section(), needle).toContain(needle);
    }

    expect(listed()).toBe(plain);
    expect(formatPromotionsList([row])).toBe(plain);

    pin("pin", "validated");
    expect(listed()).toBe(plain);
  });

  test("T4: a pin wins over an applied row", () => {
    expect(section(), "replaced by an `applied` row and then by a `pin` row").toContain(
      "replaced by an `applied` row and then by a `pin` row",
    );

    pin("applied", "degraded");
    expect(listed()).toBe(`${plain} qualification=degraded`);

    pin("pin", "experimental");
    expect(listed()).toBe(`${plain} qualification=experimental`);
  });

  test("T4b: a pin written before a later applied row still wins", () => {
    pin("pin", "experimental");
    expect(listed()).toBe(`${plain} qualification=experimental`);

    pin("applied", "degraded");
    expect(listed()).toBe(`${plain} qualification=experimental`);
  });

  test("T4c: a custom catalog stage is replaced by an applied row and then by a pin", () => {
    seedCatalogStage("experimental");
    expect(listed()).toBe(`${plain} qualification=experimental`);

    pin("applied", "degraded");
    expect(listed()).toBe(`${plain} qualification=degraded`);

    pin("pin", "validated");
    expect(listed()).toBe(plain);
  });

  test("T5: a remote --node read is unflagged", () => {
    for (const needle of [
      "that node's `promotions` query (`packages/remote/src/router.ts`)",
      "because the stage map is node-local",
      "With `--node <name>` naming a remote node",
    ]) {
      expect(section(), needle).toContain(needle);
    }

    const runPromotions = enclosingBody(cliCatalogSrc, "async function runPromotions(");
    expect(runPromotions, "runPromotions signature").not.toBe("");
    expect(runPromotions).toContain("getNodeClient().promotions.query()");
    expect(routerSrc).toContain("promotions: t.procedure.query(");
  });
});
