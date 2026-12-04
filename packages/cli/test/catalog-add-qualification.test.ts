// Part of #518: catalog add flags experimental and degraded rels
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { makeTempRuntime, runCli } from "./helpers.js";

const REL = "Qual-Add-GGUF/qual-add-Q4.gguf";
const POSITIONALS = [
  "unsloth/Qual-Add-GGUF",
  "qual-add-Q4.gguf",
  "Qual Add",
  "custom",
  "general",
  "candidate",
];
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";

describe("#518 catalog add qualification flags", () => {
  let temp: ReturnType<typeof makeTempRuntime>;

  beforeEach(() => {
    temp = makeTempRuntime();
  });

  afterEach(() => {
    temp.cleanup();
  });

  function pinStage(stage: string): void {
    const pin = runCli(["qualification", "pin", REL, stage, "--reason", "t"], temp.env);
    expect(pin.code).toBe(0);
  }

  function addLines(extraArgs: string[] = []): string[] {
    const add = runCli(["catalog", "add", ...POSITIONALS, ...extraArgs], temp.env);
    expect(add.code).toBe(0);
    return add.stdout.split("\n");
  }

  function expectSuccessfulAddShape(lines: string[]): void {
    expect(lines[0]?.startsWith("Added curated entry to ")).toBe(true);
    expect(lines[1]).toBe("  id=qual-add-gguf-custom");
    expect(lines[2]).toBe(`  model=${REL}`);
  }

  function expectNoQualificationLine(lines: string[]): void {
    expectSuccessfulAddShape(lines);
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe("");
    expect(lines.some((line) => line.includes("qualification="))).toBe(false);
  }

  test("R1: add output flags catalog-meta experimental", () => {
    const lines = addLines(["--meta", '{"qualification":{"stage":"experimental"}}']);

    expect(lines[0]?.startsWith("Added curated entry to ")).toBe(true);
    expect(lines[2]).toBe(`  model=${REL}`);
    expect(lines[3]).toBe("  qualification=experimental");
    expect(lines).toHaveLength(5);
    expect(lines[4]).toBe("");
  });

  test("R2: add output flags catalog-meta degraded", () => {
    const lines = addLines(["--meta", '{"qualification":{"stage":"degraded"}}']);

    expect(lines[0]?.startsWith("Added curated entry to ")).toBe(true);
    expect(lines[2]).toBe(`  model=${REL}`);
    expect(lines[3]).toBe("  qualification=degraded");
    expect(lines).toHaveLength(5);
    expect(lines[4]).toBe("");
  });

  test("R3: add output honours a degraded qualification pin", () => {
    pinStage("degraded");
    const lines = addLines();

    expect(lines[0]?.startsWith("Added curated entry to ")).toBe(true);
    expect(lines[2]).toBe(`  model=${REL}`);
    expect(lines[3]).toBe("  qualification=degraded");
    expect(lines).toHaveLength(5);
    expect(lines[4]).toBe("");
  });

  test("R4: catalog help documents the add qualification line", () => {
    const help = runCli(["catalog", "--help"], temp.env);

    expect(help.code).toBe(0);
    expect(help.stdout).toContain("a fourth line '  qualification=<stage>' follows");
  });

  test("G1: add output stays unchanged without a stage or override", () => {
    expectNoQualificationLine(addLines());
  });

  test("G2: a validated pin wins over catalog-meta experimental", () => {
    pinStage("validated");

    expectNoQualificationLine(addLines(["--meta", '{"qualification":{"stage":"experimental"}}']));
  });

  test("G3: catalog-meta candidate prints no qualification line", () => {
    expectNoQualificationLine(addLines(["--meta", '{"qualification":{"stage":"candidate"}}']));
  });

  test("G4: a refused add prints nothing on stdout", () => {
    const add = runCli(
      ["catalog", "add", "unsloth/GLM-5.3-Flash-AJ-GGUF", GLM_REL, "GLM", "glm", "general"],
      temp.env,
    );

    expect(add.stdout).toBe("");
    expect(add.code).toBe(1);
    expect(add.stderr).toContain("Catalog already contains");
  });
});
