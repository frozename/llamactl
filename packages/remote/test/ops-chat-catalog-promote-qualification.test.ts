// Part of #518: Ops Chat catalog.promote and catalog.promoteDelete flag experimental and degraded rels
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { router } from "../src/router.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const PROMOTE_TOOL = "llamactl.catalog.promote";
const PROMOTE_DELETE_TOOL = "llamactl.catalog.promoteDelete";
const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const NON_EXPERIMENTAL_RELS = [
  ...new Set(
    BUILTIN_CATALOG.filter(
      (candidate) => candidate.rel !== EXP_REL && candidate.qualification?.stage !== "experimental",
    ).map((candidate) => candidate.rel),
  ),
];
const OTHER_REL = NON_EXPERIMENTAL_RELS[0] ?? "missing-first-non-experimental-rel.gguf";
const THIRD_REL =
  NON_EXPERIMENTAL_RELS.find((rel) => rel !== OTHER_REL) ??
  "missing-second-non-experimental-rel.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";
const FIXED_NOW = new Date("2026-01-01T00:00:00.000Z");

type Caller = ReturnType<typeof router.createCaller>;
type PromoteInput = Parameters<Caller["promote"]>[0];
type PromoteDeleteInput = Parameters<Caller["promoteDelete"]>[0];
type OperatorRunToolResult = Awaited<ReturnType<Caller["operatorRunTool"]>>;

type PromotionRow = {
  profile: string;
  preset: string;
  rel: string;
  updated_at: string;
  qualificationStage?: string;
};

const originalEnv = { ...process.env };
let root = "";
let runtimeDir = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-catalog-promote-qualification-"));
  runtimeDir = join(root, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: join(root, "dev"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(root, "preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(root, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(root, "curated-models.tsv"),
    LLAMACTL_OPS_CHAT_AUDIT: join(root, "ops-chat", "audit.jsonl"),
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMACTL_WORKLOADS_DIR: join(root, "workloads"),
    LLAMACTL_CONFIG: join(root, "config"),
  });
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  rmSync(root, { recursive: true, force: true });
  root = "";
  runtimeDir = "";
});

function presetFile(): string {
  return join(root, "preset-overrides.tsv");
}

function qualificationFile(): string {
  return join(root, "qualification-overrides.tsv");
}

function writeLines(file: string, lines: readonly string[]): void {
  writeFileSync(file, lines.length === 0 ? "" : `${lines.join("\n")}\n`, "utf8");
}

function presetLine(profile: string, preset: string, rel: string): string {
  return [profile, preset, rel, UPDATED_AT].join("\t");
}

function qualificationLine(
  rel: string,
  action: "pin" | "freeze" | "applied",
  stage: string,
): string {
  return [rel, action, stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writePresetRows(lines: readonly string[]): void {
  writeLines(presetFile(), lines);
}

function writeQualificationRows(lines: readonly string[]): void {
  writeLines(qualificationFile(), lines);
}

function promotePayload(rel: string, preset: PromoteInput["preset"] = "best"): PromoteInput {
  return { profile: "macbook-pro-48g", preset, rel };
}

function promoteDeletePayload(preset: PromoteDeleteInput["preset"] = "best"): PromoteDeleteInput {
  return { profile: "macbook-pro-48g", preset };
}

async function runOperatorTool(
  name: string,
  toolArguments: Record<string, unknown>,
  dryRun: boolean,
): Promise<OperatorRunToolResult> {
  return await router.createCaller({}).operatorRunTool({
    name,
    arguments: toolArguments,
    dryRun,
  });
}

function resultRows(result: unknown): PromotionRow[] {
  expect(Array.isArray(result)).toBe(true);
  return result as PromotionRow[];
}

function rowByRel(rows: readonly PromotionRow[], rel: string): PromotionRow {
  const row = rows.find((candidate) => candidate.rel === rel);
  expect(row, `row for ${rel}`).toBeDefined();
  if (row === undefined) throw new Error(`unreachable: row for ${rel}`);
  return row;
}

describe("Ops Chat catalog promote qualification stages", () => {
  test("fixture guard: EXP_REL is experimental and the other rels are not", () => {
    const experimental = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    const other = BUILTIN_CATALOG.find((candidate) => candidate.rel === OTHER_REL);
    const third = BUILTIN_CATALOG.find((candidate) => candidate.rel === THIRD_REL);

    expect(experimental?.qualification?.stage).toBe("experimental");
    expect(other).toBeDefined();
    expect(third).toBeDefined();
    expect(other?.qualification?.stage).not.toBe("experimental");
    expect(third?.qualification?.stage).not.toBe("experimental");
    expect(THIRD_REL).not.toBe(OTHER_REL);
  });

  test("R1: wet promote flags a pinned degraded promoted row", async () => {
    writeQualificationRows([qualificationLine(OTHER_REL, "pin", "degraded")]);
    const payload = promotePayload(OTHER_REL);

    const res = await runOperatorTool(PROMOTE_TOOL, { ...payload }, false);

    expect(res.ok).toBe(true);
    expect(rowByRel(resultRows(res.result), OTHER_REL).qualificationStage).toBe("degraded");
  });

  test("R2: wet promote flags every remaining row, not only the promoted one", async () => {
    writePresetRows([presetLine("macbook-pro-48g", "fast", EXP_REL)]);
    const payload = promotePayload(THIRD_REL);

    const res = await runOperatorTool(PROMOTE_TOOL, { ...payload }, false);

    expect(res.ok).toBe(true);
    const rows = resultRows(res.result);
    expect(rowByRel(rows, EXP_REL).qualificationStage).toBe("experimental");
    expect("qualificationStage" in rowByRel(rows, THIRD_REL)).toBe(false);
  });

  test("R3: dry-run promote flags the experimental wouldWrite row and writes nothing", async () => {
    const payload = promotePayload(EXP_REL);

    const res = await runOperatorTool(PROMOTE_TOOL, { ...payload }, true);

    expect(res.ok).toBe(true);
    const result = res.result as {
      dryRun: boolean;
      wouldWrite: Record<string, unknown>;
    };
    expect(result.dryRun).toBe(true);
    expect(result.wouldWrite).toEqual({
      profile: "macbook-pro-48g",
      preset: "best",
      rel: EXP_REL,
      qualificationStage: "experimental",
    });
    expect(existsSync(presetFile())).toBe(false);
  });

  test("R4: dry-run promote flags an applied degraded wouldWrite row", async () => {
    writeQualificationRows([qualificationLine(OTHER_REL, "applied", "degraded")]);
    const payload = promotePayload(OTHER_REL);

    const res = await runOperatorTool(PROMOTE_TOOL, { ...payload }, true);

    expect(res.ok).toBe(true);
    const result = res.result as {
      wouldWrite: { qualificationStage?: string };
    };
    expect(result.wouldWrite.qualificationStage).toBe("degraded");
  });

  test("R5: wet promoteDelete flags the remaining degraded row", async () => {
    writePresetRows([
      presetLine("macbook-pro-48g", "best", THIRD_REL),
      presetLine("macbook-pro-48g", "fast", OTHER_REL),
    ]);
    writeQualificationRows([qualificationLine(OTHER_REL, "pin", "degraded")]);

    const res = await runOperatorTool(
      PROMOTE_DELETE_TOOL,
      { ...promoteDeletePayload("best") },
      false,
    );

    expect(res.ok).toBe(true);
    expect(resultRows(res.result)).toEqual([
      {
        profile: "macbook-pro-48g",
        preset: "fast",
        rel: OTHER_REL,
        updated_at: UPDATED_AT,
        qualificationStage: "degraded",
      },
    ]);
  });

  test("G1: wet promote of an unpinned rel deep-equals the plain promote rows", async () => {
    setSystemTime(FIXED_NOW);
    try {
      const seedLine = presetLine("macbook-pro-48g", "fast", THIRD_REL);
      writePresetRows([seedLine]);
      const payload = promotePayload(OTHER_REL);
      const plainRows = await router.createCaller({}).promote(payload);
      writePresetRows([seedLine]);

      const res = await runOperatorTool(PROMOTE_TOOL, { ...payload }, false);

      expect(res.ok).toBe(true);
      const rows = resultRows(res.result);
      expect(rows).toEqual(plainRows);
      expect(rows.map((row) => row.rel)).toEqual(plainRows.map((row) => row.rel));
      for (const row of rows) {
        expect("qualificationStage" in row).toBe(false);
      }
    } finally {
      setSystemTime();
    }
  });

  test("G2: candidate and validated pins add no qualificationStage key", async () => {
    writePresetRows([presetLine("macbook-pro-48g", "fast", THIRD_REL)]);
    writeQualificationRows([
      qualificationLine(OTHER_REL, "pin", "candidate"),
      qualificationLine(THIRD_REL, "pin", "validated"),
    ]);
    const payload = promotePayload(OTHER_REL);

    const res = await runOperatorTool(PROMOTE_TOOL, { ...payload }, false);

    expect(res.ok).toBe(true);
    const rows = resultRows(res.result);
    expect("qualificationStage" in rowByRel(rows, OTHER_REL)).toBe(false);
    expect("qualificationStage" in rowByRel(rows, THIRD_REL)).toBe(false);
  });

  test("G3: dry-run promoteDelete still returns exactly the removal preview", async () => {
    const payload = promoteDeletePayload("best");

    const res = await runOperatorTool(PROMOTE_DELETE_TOOL, { ...payload }, true);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ dryRun: true, wouldRemove: payload });
  });

  test("G4: wet promote of an experimental rel still fails and writes nothing", async () => {
    const payload = promotePayload(EXP_REL);

    const res = await runOperatorTool(PROMOTE_TOOL, { ...payload }, false);

    expect(res.ok).toBe(false);
    expect(existsSync(presetFile())).toBe(false);
  });
});
