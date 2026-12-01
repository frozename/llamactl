// Part of #518: catalog status exposes experimental and degraded qualification stages
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { makeTempRuntime, requireRecord, runCli } from "./helpers.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";

describe("#518 catalog status qualification stage", () => {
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

  function statusJson(rel: string): { stdout: string; record: Record<string, unknown> } {
    const status = runCli(["catalog", "status", rel, "--json"], temp.env);
    expect(status.code).toBe(0);
    return { stdout: status.stdout, record: requireRecord(JSON.parse(status.stdout)) };
  }

  function expectNoQualificationLine(stdout: string): void {
    expect(stdout.split("\n").some((line) => line.startsWith("qualification="))).toBe(false);
  }

  test("marks a catalog-experimental rel with qualificationStage in json", () => {
    const { record } = statusJson(GLM);
    expect(record["qualificationStage"]).toBe("experimental");
  });

  test("marks an override-degraded rel with qualificationStage in json", () => {
    pinStage(PLAIN, "degraded");

    const { record } = statusJson(PLAIN);
    expect(record["qualificationStage"]).toBe("degraded");
  });

  test("prints a catalog-experimental stage as the final text line", () => {
    const status = runCli(["catalog", "status", GLM], temp.env);
    expect(status.code).toBe(0);

    const lines = status.stdout.split("\n");
    const hfIndex = lines.findIndex((line) => line.startsWith("hf_enabled="));
    const qualificationIndex = lines.indexOf("qualification=experimental");
    expect(hfIndex).toBeGreaterThanOrEqual(0);
    expect(qualificationIndex).toBeGreaterThanOrEqual(0);
    expect(qualificationIndex).toBeGreaterThan(hfIndex);
    expect(lines.filter((line) => line.length > 0).at(-1)).toBe("qualification=experimental");
  });

  test("prints an override-degraded stage in the text output", () => {
    pinStage(PLAIN, "degraded");

    const status = runCli(["catalog", "status", PLAIN], temp.env);
    expect(status.code).toBe(0);
    expect(status.stdout.split("\n")).toContain("qualification=degraded");
  });

  test("documents qualificationStage in the catalog status help block", () => {
    const help = runCli(["catalog", "--help"], temp.env);
    expect(help.code).toBe(0);

    const start = help.stdout.indexOf("status <rel> [--json]");
    const end = help.stdout.indexOf("add <hf-repo>", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const statusBlock = help.stdout.slice(start, end);
    expect(statusBlock).toContain("qualificationStage");
    expect(statusBlock).toContain("qualification=<stage>");
  });

  describe("guards", () => {
    test("an unpinned catalog-plain rel stays unflagged", () => {
      const { stdout, record } = statusJson(PLAIN);
      expect(Object.keys(record)).toEqual(["rel", "installed", "quant", "catalog", "class", "hf"]);
      expectNoQualificationLine(stdout);
    });

    test("a candidate override wins over catalog experimental meta without being flagged", () => {
      pinStage(GLM, "candidate");

      const { record } = statusJson(GLM);
      expect(Object.hasOwn(record, "qualificationStage")).toBe(false);

      const status = runCli(["catalog", "status", GLM], temp.env);
      expect(status.code).toBe(0);
      expectNoQualificationLine(status.stdout);
    });

    test("a validated override stays unflagged", () => {
      pinStage(PLAIN, "validated");

      const { record } = statusJson(PLAIN);
      expect(Object.hasOwn(record, "qualificationStage")).toBe(false);

      const status = runCli(["catalog", "status", PLAIN], temp.env);
      expect(status.code).toBe(0);
      expectNoQualificationLine(status.stdout);
    });
  });
});
