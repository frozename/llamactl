// Part of frozename/llamactl#518: bench compare flags experimental and degraded rels
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { mkdirSync, writeFileSync } from "../src/safe-fs.js";
import { makeTempRuntime, runCli } from "./helpers.js";

const GEMMA = "gemma-4-31B-it-GGUF/gemma-4-31B-it-UD-Q4_K_XL.gguf";
const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";

describe("llamactl bench compare qualification (#518)", () => {
  let temp: ReturnType<typeof makeTempRuntime>;

  const seedBenchFiles = (): void => {
    mkdirSync(temp.runtimeDir, { recursive: true });
    writeFileSync(
      join(temp.runtimeDir, "llama-bench-profiles.tsv"),
      `macbook-pro-48g\tgemma-4-31B-it-GGUF/gemma-4-31B-it-UD-Q4_K_XL.gguf\tvision\t32768\tunknown\tdefault\t11.134248\t103.179705\t2026-04-17T08:00:00-0300\n`,
    );
    writeFileSync(
      join(temp.runtimeDir, "llama-bench-history.tsv"),
      `2026-04-17T08:00:00-0300\tmacbook-pro-48g\tgemma-4-31B-it-GGUF/gemma-4-31B-it-UD-Q4_K_XL.gguf\tvision\t32768\tunknown\tdefault\t11.134248\t103.179705\t-fa on -b 2048 -ub 512\n`,
    );
  };

  const pin = (stage: string): void => {
    writeFileSync(
      join(temp.runtimeDir, "qualification-overrides.tsv"),
      `${GEMMA}\tpin\t${stage}\ttest\tbench compare flag\t2026-11-28T00:00:00Z\n`,
    );
  };

  const lineFor = (stdout: string, rel: string): string => {
    const line = stdout.split("\n").find((candidate) => candidate.includes(`model=${rel}`));
    expect(line).toBeDefined();
    if (line === undefined) throw new Error(`missing compare row for ${rel}`);
    return line;
  };

  beforeEach(() => {
    temp = makeTempRuntime();
    seedBenchFiles();
  });

  afterEach(() => {
    temp.cleanup();
  });

  test("R1: pinned experimental rel carries qualification on tuned compare rows", () => {
    pin("experimental");
    const r = runCli(["bench", "compare", "all", "all"], temp.env);
    expect(r.code).toBe(0);
    expect(lineFor(r.stdout, GEMMA)).toEndWith(`model=${GEMMA} qualification=experimental`);
  });

  test("R2: pinned degraded rel carries qualification on tuned compare rows", () => {
    pin("degraded");
    const r = runCli(["bench", "compare", "all", "all"], temp.env);
    expect(r.code).toBe(0);
    expect(lineFor(r.stdout, GEMMA)).toEndWith(`model=${GEMMA} qualification=degraded`);
  });

  test("R3: builtin experimental rel carries qualification on missing_benchmarks rows", () => {
    const r = runCli(["bench", "compare", "all", "all"], temp.env);
    expect(r.code).toBe(0);
    expect(lineFor(r.stdout, GLM)).toEndWith(`model=${GLM} qualification=experimental`);
  });

  test("R4: compare help documents the qualification suffix", () => {
    const r = runCli(["bench", "compare", "--help"], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("qualification=");
  });

  test("G1: an unstaged row stays byte-identical", () => {
    const r = runCli(["bench", "compare", "all", "all"], temp.env);
    expect(r.code).toBe(0);
    expect(lineFor(r.stdout, GEMMA)).toEndWith(`model=${GEMMA}`);
  });

  test("G2: production and validated pins do not add a qualification suffix", () => {
    pin("production");
    const production = runCli(["bench", "compare", "all", "all"], temp.env);
    expect(production.code).toBe(0);
    expect(lineFor(production.stdout, GEMMA)).toEndWith(`model=${GEMMA}`);

    pin("validated");
    const validated = runCli(["bench", "compare", "all", "all"], temp.env);
    expect(validated.code).toBe(0);
    expect(lineFor(validated.stdout, GEMMA)).toEndWith(`model=${GEMMA}`);
  });

  test("G3: pinning experimental preserves the header and tuned row ordering fields", () => {
    pin("experimental");
    const r = runCli(["bench", "compare", "all", "all"], temp.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toStartWith("class=all scope=all\n");
    expect(lineFor(r.stdout, GEMMA)).toContain("tuned=default");
  });
});
