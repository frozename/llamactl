// Part of #518: catalog list --json flags experimental and degraded rels
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { makeTempRuntime, parseJsonArray, requireRecord, runCli } from "./helpers.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";

describe("#518 catalog list qualification flags", () => {
  let temp: ReturnType<typeof makeTempRuntime>;

  beforeEach(() => {
    temp = makeTempRuntime();
  });

  afterEach(() => {
    temp.cleanup();
  });

  function pinStage(rel: string, stage: string): void {
    const pin = runCli(["qualification", "pin", rel, stage, "--reason", "t"], temp.env);
    expect(pin.code).toBe(0);
  }

  function listJson(scope?: string): Record<string, unknown>[] {
    const list = runCli(["catalog", "list", ...(scope ? [scope] : []), "--json"], temp.env);
    expect(list.code).toBe(0);
    return parseJsonArray(list.stdout).map(requireRecord);
  }

  function rowFor(rows: Record<string, unknown>[], rel: string): Record<string, unknown> {
    const row = rows.find((candidate) => candidate["rel"] === rel);
    expect(row).toBeDefined();
    if (row === undefined) throw new Error(`missing catalog row ${rel}`);
    return row;
  }

  test("marks a catalog-experimental rel with qualificationStage in json", () => {
    const rows = listJson();
    const plain = rowFor(rows, PLAIN);
    expect(Object.hasOwn(plain, "qualification")).toBe(false);
    expect(Object.hasOwn(plain, "qualificationStage")).toBe(false);

    expect(rowFor(rows, GLM)["qualificationStage"]).toBe("experimental");
  });

  test("marks an override-degraded rel with qualificationStage in json", () => {
    pinStage(PLAIN, "degraded");

    const rows = listJson();
    expect(rowFor(rows, PLAIN)["qualificationStage"]).toBe("degraded");
  });

  test("uses override stages without rewriting catalog qualification meta", () => {
    pinStage(GLM, "candidate");
    pinStage(PLAIN, "experimental");

    const rows = listJson();
    const glm = rowFor(rows, GLM);
    expect(Object.hasOwn(glm, "qualificationStage")).toBe(false);
    expect(glm["qualification"]).toEqual({ stage: "experimental" });

    expect(rowFor(rows, PLAIN)["qualificationStage"]).toBe("experimental");
  });

  test("documents qualificationStage in catalog help", () => {
    const help = runCli(["catalog", "--help"], temp.env);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("list [all|builtin|custom] [--json|--tsv]");
    expect(help.stdout).toContain("qualificationStage");
  });

  describe("guards", () => {
    test("the tsv output stays unchanged by qualification pins", () => {
      pinStage(PLAIN, "degraded");

      const list = runCli(["catalog", "list"], temp.env);
      expect(list.code).toBe(0);
      expect(list.stdout).not.toContain("qualificationStage");
      expect(list.stdout).not.toContain("degraded");
      expect(list.stdout.trim().split("\n")).toHaveLength(21);
    });

    test("the custom scope filter still returns an empty json array", () => {
      expect(listJson("custom")).toEqual([]);
    });
  });
});
