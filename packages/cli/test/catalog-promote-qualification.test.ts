// Part of frozename/llamactl#518: catalog promote flags a degraded rel
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "../src/safe-fs.js";
import { makeTempRuntime, runCli } from "./helpers.js";

const QUAL_OVERRIDES_ENV = "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE";
const GEMMA = "gemma-4-31B-it-GGUF/gemma-4-31B-it-UD-Q4_K_XL.gguf";
const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PROFILE = "macbook-pro-48g";
const PLAIN = "Plain-GGUF/plain.gguf";

type OverrideAction = "pin" | "applied";

interface OverrideRow {
  rel: string;
  action: OverrideAction;
  stage: string;
}

function promotedOutput(rel: string, preset: string): string {
  return `Promoted ${rel}\nprofile=${PROFILE} preset=${preset}\n`;
}

function degradedOutput(rel: string, preset: string): string {
  return `${promotedOutput(rel, preset)}qualification=degraded\n`;
}

describe("llamactl catalog promote qualification (#518)", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let savedQualEnv: string | undefined;

  const writeQualificationOverrides = (rows: readonly OverrideRow[]): void => {
    mkdirSync(temp.runtimeDir, { recursive: true });
    writeFileSync(
      join(temp.runtimeDir, "qualification-overrides.tsv"),
      rows
        .map(
          ({ rel, action, stage }) =>
            `${rel}\t${action}\t${stage}\ttest\tpromote flag\t2026-11-29T00:00:00Z\n`,
        )
        .join(""),
    );
  };

  beforeEach(() => {
    temp = makeTempRuntime();
    savedQualEnv = process.env[QUAL_OVERRIDES_ENV];
    Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
  });

  afterEach(() => {
    if (savedQualEnv === undefined) Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
    else process.env[QUAL_OVERRIDES_ENV] = savedQualEnv;
    temp.cleanup();
  });

  test("R1: a pinned degraded rel carries qualification on promote", () => {
    writeQualificationOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);
    const r = runCli(["catalog", "promote", PROFILE, "best", GEMMA], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(degradedOutput(GEMMA, "best"));
  });

  test("R2: an applied degraded row carries qualification on promote", () => {
    writeQualificationOverrides([{ rel: GEMMA, action: "applied", stage: "degraded" }]);
    const r = runCli(["catalog", "promote", PROFILE, "balanced", GEMMA], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(degradedOutput(GEMMA, "balanced"));
  });

  test("R3: promote resolves the alias before reading the qualification stage", () => {
    writeQualificationOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);
    const r = runCli(["catalog", "promote", PROFILE, "fast", "31b"], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(degradedOutput(GEMMA, "fast"));
  });

  test("R4: catalog help documents the degraded qualification line on promote", () => {
    const r = runCli(["catalog", "--help"], temp.env);
    expect(r.code).toBe(0);
    const start = r.stdout.indexOf("  promote <profile>");
    expect(start).toBeGreaterThanOrEqual(0);
    const end = r.stdout.indexOf("  promotions", start);
    expect(end).toBeGreaterThan(start);
    expect(r.stdout.slice(start, end)).toContain("qualification=degraded");
  });

  test("G1: a pinned validated rel promotes without a qualification line", () => {
    writeQualificationOverrides([{ rel: GEMMA, action: "pin", stage: "validated" }]);
    const r = runCli(["catalog", "promote", PROFILE, "best", GEMMA], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(promotedOutput(GEMMA, "best"));
  });

  test("G2: an unstaged rel promotes without a qualification line", () => {
    const r = runCli(["catalog", "promote", PROFILE, "best", PLAIN], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(promotedOutput(PLAIN, "best"));
  });

  test("G3: a validated pin wins over an earlier applied degraded row", () => {
    writeQualificationOverrides([
      { rel: GEMMA, action: "applied", stage: "degraded" },
      { rel: GEMMA, action: "pin", stage: "validated" },
    ]);
    const r = runCli(["catalog", "promote", PROFILE, "best", GEMMA], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(promotedOutput(GEMMA, "best"));
  });

  test("G4: a builtin experimental rel is still refused", () => {
    const r = runCli(["catalog", "promote", PROFILE, "best", GLM], temp.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`catalog promote: model '${GLM}' is experimental (#518)`);
    expect(r.stdout).not.toContain("Promoted");
    expect(r.stdout).not.toContain("qualification=");
  });

  test("G5: the preset override row stays stage-free", () => {
    writeQualificationOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);
    const r = runCli(["catalog", "promote", PROFILE, "best", GEMMA], temp.env);
    expect(r.code).toBe(0);

    const file = join(temp.runtimeDir, "preset-overrides.tsv");
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("qualification");
    const rows = text.split("\n").filter((line) => line.length > 0);
    expect(rows).toHaveLength(1);
    const cols = rows[0]?.split("\t") ?? [];
    expect(cols).toHaveLength(4);
    expect(cols[0]).toBe(PROFILE);
    expect(cols[1]).toBe("best");
    expect(cols[2]).toBe(GEMMA);
  });
});
