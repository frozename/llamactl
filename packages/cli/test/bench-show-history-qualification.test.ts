// Part of frozename/llamactl#518: bench show and history flag experimental and degraded rels
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { mkdirSync, writeFileSync } from "../src/safe-fs.js";
import { makeTempRuntime, runCli } from "./helpers.js";

const GEMMA = "gemma-4-31B-it-GGUF/gemma-4-31B-it-UD-Q4_K_XL.gguf";
const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const CURRENT_PROFILE_ROW = `macbook-pro-48g\t${GEMMA}\tvision\t32768\tunknown\tdefault\t11.134248\t103.179705\t2026-04-17T08:00:00-0300\n`;
const CURRENT_HISTORY_ROW = `2026-04-17T08:00:00-0300\tmacbook-pro-48g\t${GEMMA}\tvision\t32768\tunknown\tdefault\t11.134248\t103.179705\t-fa on -b 2048 -ub 512\n`;
const LEGACY_PROFILE_ROW = `${GEMMA}\tdefault\t9.5\t90.0\t2026-04-10T08:00:00-0300\n`;
const LEGACY_GLM_HISTORY_ROW = `2026-04-18T08:00:00-0300\t${GLM}\tdefault\t5.0\t50.0\t-fa on\n`;

describe("llamactl bench show/history qualification (#518)", () => {
  let temp: ReturnType<typeof makeTempRuntime>;

  const writeRuntimeFile = (name: string, contents: string): void => {
    mkdirSync(temp.runtimeDir, { recursive: true });
    writeFileSync(join(temp.runtimeDir, name), contents);
  };

  const seedCurrentProfile = (): void => {
    writeRuntimeFile("llama-bench-profiles.tsv", CURRENT_PROFILE_ROW);
  };

  const seedCurrentHistory = (): void => {
    writeRuntimeFile("llama-bench-history.tsv", CURRENT_HISTORY_ROW);
  };

  const pin = (stage: string): void => {
    writeRuntimeFile(
      "qualification-overrides.tsv",
      `${GEMMA}\tpin\t${stage}\ttest\tbench show flag\t2026-11-28T00:00:00Z\n`,
    );
  };

  const lineFor = (stdout: string, rel: string): string => {
    const line = stdout.split("\n").find((candidate) => candidate.includes(`model=${rel}`));
    expect(line).toBeDefined();
    if (line === undefined) throw new Error(`missing history row for ${rel}`);
    return line;
  };

  beforeEach(() => {
    temp = makeTempRuntime();
  });

  afterEach(() => {
    temp.cleanup();
  });

  test("R1: pinned experimental rel carries qualification on bench show", () => {
    seedCurrentProfile();
    pin("experimental");
    const r = runCli(["bench", "show", "31b"], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toEndWith("launch_args=-fa on -b 2048 -ub 512\nqualification=experimental\n");
  });

  test("R2: pinned degraded rel carries qualification on bench show", () => {
    seedCurrentProfile();
    pin("degraded");
    const r = runCli(["bench", "show", "31b"], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toEndWith("launch_args=-fa on -b 2048 -ub 512\nqualification=degraded\n");
  });

  test("R3: pinned degraded rel carries qualification on a legacy bench show row", () => {
    writeRuntimeFile("llama-bench-profiles.tsv", LEGACY_PROFILE_ROW);
    pin("degraded");
    const r = runCli(["bench", "show", "31b"], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("machine=legacy\n");
    expect(r.stdout).toContain("mode=legacy\n");
    expect(r.stdout).toEndWith("\nqualification=degraded\n");
  });

  test("R4: pinned degraded rel carries qualification on bench history", () => {
    seedCurrentHistory();
    pin("degraded");
    const r = runCli(["bench", "history", "all"], temp.env);
    expect(r.code).toBe(0);
    expect(lineFor(r.stdout, GEMMA)).toEndWith(
      " | launch_args=-fa on -b 2048 -ub 512 | qualification=degraded",
    );
  });

  test("R5: builtin experimental rel carries qualification on a legacy bench history row", () => {
    writeRuntimeFile("llama-bench-history.tsv", LEGACY_GLM_HISTORY_ROW);
    const r = runCli(["bench", "history", "all"], temp.env);
    expect(r.code).toBe(0);
    expect(lineFor(r.stdout, GLM)).toEndWith(" | launch_args=-fa on | qualification=experimental");
  });

  test("R6: bench show help documents the qualification line", () => {
    const r = runCli(["bench", "show", "--help"], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("qualification=<stage>");
  });

  test("R7: bench help pins the qualification wording per section", () => {
    const r = runCli(["bench", "show", "--help"], temp.env);
    expect(r.code).toBe(0);
    const section = (start: string, end: string): string => {
      const from = r.stdout.indexOf(start);
      expect(from).toBeGreaterThanOrEqual(0);
      const to = r.stdout.indexOf(end, from + start.length);
      expect(to).toBeGreaterThan(from);
      return r.stdout.slice(from, to).replaceAll(/\s+/g, " ");
    };
    const show = section("  show <target>", "  history [target]");
    const history = section("  history [target]", "  compare [class]");
    expect(show).toContain("'qualification=<stage>' line follows launch_args.");
    expect(history).toContain("'| qualification=<stage>'.");
    expect(show).not.toContain("'| qualification=<stage>'");
  });

  test("G1: an unstaged bench show row stays byte-identical", () => {
    seedCurrentProfile();
    const r = runCli(["bench", "show", "31b"], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toEndWith("launch_args=-fa on -b 2048 -ub 512\n");
    expect(r.stdout).not.toContain("qualification");
  });

  test("G2: production and validated pins do not add qualification to show or history", () => {
    seedCurrentProfile();
    seedCurrentHistory();
    for (const stage of ["production", "validated"]) {
      pin(stage);
      const show = runCli(["bench", "show", "31b"], temp.env);
      expect(show.code).toBe(0);
      expect(show.stdout).not.toContain("qualification");

      const history = runCli(["bench", "history", "all"], temp.env);
      expect(history.code).toBe(0);
      expect(lineFor(history.stdout, GEMMA)).toEndWith(" | launch_args=-fa on -b 2048 -ub 512");
    }
  });

  test("G3: the no-record bench show path stays unchanged for an experimental rel", () => {
    const r = runCli(["bench", "show", GLM], temp.env);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe(`No tuned launch profile recorded for ${GLM}\n`);
  });

  test("G4: an unstaged filtered bench history row stays unchanged", () => {
    seedCurrentHistory();
    const r = runCli(["bench", "history", GEMMA], temp.env);
    expect(r.code).toBe(0);
    expect(lineFor(r.stdout, GEMMA)).not.toContain("qualification");
  });
});
