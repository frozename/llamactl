// Part of #518
import type { workloadApply, workloadStore } from "@llamactl/remote";

import { qualificationOverrides } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runExpose } from "../src/commands/expose.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

interface ExposeDeps {
  applyOne?: typeof workloadApply.applyOne;
  saveWorkload?: typeof workloadStore.saveWorkload;
  getNodeClientByName?: (nodeName: string) => unknown;
  listNodeRuns?: () => readonly unknown[];
}

type RunExposeWithDeps = (args: string[], deps?: ExposeDeps) => Promise<number>;
const runExposeWithDeps = runExpose as unknown as RunExposeWithDeps;

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";
const UNFLAGGED_TEXT = "started modelrun/x518 on node n518\n  manifest:  /tmp/x518.yaml\n";
const UNFLAGGED_JSON = {
  workload: "x518",
  node: "n518",
  action: "started",
  manifest: "/tmp/x518.yaml",
  advertisedEndpoint: null,
  openaiBaseUrl: null,
} as const;

type QualificationAction = "pin" | "applied";
type QualificationStage = "experimental" | "degraded" | "candidate" | "validated" | "production";

let tmp = "";
let stdoutText = "";
let stderrText = "";
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);
const originalConfigEnv = process.env["LLAMACTL_CONFIG"];
const originalWorkloadsEnv = process.env["LLAMACTL_WORKLOADS_DIR"];
const originalRuntimeDirEnv = process.env["LOCAL_AI_RUNTIME_DIR"];
const originalQualificationOverridesEnv = process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"];
const originalCustomCatalogEnv = process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"];

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-expose-518-"));
  stdoutText = "";
  stderrText = "";
  process.stdout.write = (chunk: string | Uint8Array): true => {
    stdoutText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  process.stderr.write = (chunk: string | Uint8Array): true => {
    stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  process.env["LLAMACTL_CONFIG"] = join(tmp, "kubeconfig");
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LOCAL_AI_RUNTIME_DIR"] = tmp;
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = join(tmp, "qualification-overrides.tsv");
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmp, "curated-models.tsv");
});

afterEach(() => {
  process.stdout.write = originalStdoutWrite;
  process.stderr.write = originalStderrWrite;
  restoreEnv("LLAMACTL_CONFIG", originalConfigEnv);
  restoreEnv("LLAMACTL_WORKLOADS_DIR", originalWorkloadsEnv);
  restoreEnv("LOCAL_AI_RUNTIME_DIR", originalRuntimeDirEnv);
  restoreEnv("LOCAL_AI_QUALIFICATION_OVERRIDES_FILE", originalQualificationOverridesEnv);
  restoreEnv("LOCAL_AI_CUSTOM_CATALOG_FILE", originalCustomCatalogEnv);
  rmSync(tmp, { recursive: true, force: true });
});

function startedResult(error?: string): workloadApply.ApplyResult {
  return {
    action: "started",
    statusSection: {
      phase: "Running",
      serverPid: null,
      endpoint: null,
      lastTransitionTime: "t",
      conditions: [],
    },
    ...(error === undefined ? {} : { error }),
  };
}

function exposeDeps(result: workloadApply.ApplyResult = startedResult()): ExposeDeps {
  return {
    applyOne: () => Promise.resolve(result),
    saveWorkload: () => "/tmp/x518.yaml",
    getNodeClientByName: (): never => {
      throw new Error("no client");
    },
    listNodeRuns: () => [],
  };
}

function exposeArgs(target: string, json = false): string[] {
  return [target, "--node", "n518", "--name", "x518", ...(json ? ["--json"] : [])];
}

async function runTextExpose(target: string, result?: workloadApply.ApplyResult): Promise<number> {
  stdoutText = "";
  stderrText = "";
  return await runExposeWithDeps(exposeArgs(target), exposeDeps(result));
}

async function runJsonExpose(target: string): Promise<number> {
  stdoutText = "";
  stderrText = "";
  return await runExposeWithDeps(exposeArgs(target, true), exposeDeps());
}

function writeStage(rel: string, action: QualificationAction, stage: QualificationStage): void {
  qualificationOverrides.writeQualificationOverride(join(tmp, "qualification-overrides.tsv"), {
    rel,
    action,
    stage,
    author: "t",
    reason: "t",
  });
}

function parseJsonObject(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("expected JSON object");
  }
  return parsed as Record<string, unknown>;
}

function expectUnflaggedText(): void {
  expect(stdoutText).toBe(UNFLAGGED_TEXT);
}

function expectUnflaggedJson(): void {
  expect(Object.hasOwn(parseJsonObject(stdoutText), "qualificationStage")).toBe(false);
  expect(stdoutText).toBe(`${JSON.stringify(UNFLAGGED_JSON, null, 2)}\n`);
}

describe("llamactl expose qualification flags (#518)", () => {
  test("R1: text output flags a catalog-experimental rel", async () => {
    const code = await runTextExpose(GLM);

    expect(code).toBe(0);
    expect(stdoutText.split("\n")).toEqual([
      "started modelrun/x518 on node n518",
      "  manifest:  /tmp/x518.yaml",
      "  qualification=experimental",
      "",
    ]);
  });

  test("R2: text output flags a pin-degraded rel", async () => {
    writeStage(PLAIN, "pin", "degraded");

    const code = await runTextExpose(PLAIN);

    expect(code).toBe(0);
    expect(stdoutText.split("\n")).toEqual([
      "started modelrun/x518 on node n518",
      "  manifest:  /tmp/x518.yaml",
      "  qualification=degraded",
      "",
    ]);
  });

  test("R3: json output flags a catalog-experimental rel", async () => {
    const code = await runJsonExpose(GLM);

    expect(code).toBe(0);
    expect(parseJsonObject(stdoutText)).toEqual({
      ...UNFLAGGED_JSON,
      qualificationStage: "experimental",
    });
  });

  test("R4: json output flags an applied-degraded rel", async () => {
    writeStage(PLAIN, "applied", "degraded");

    const code = await runJsonExpose(PLAIN);

    expect(code).toBe(0);
    expect(parseJsonObject(stdoutText)).toEqual({
      ...UNFLAGGED_JSON,
      qualificationStage: "degraded",
    });
  });

  test("R5: expose help documents the qualification fields", async () => {
    const code = await runExposeWithDeps(["--help"]);

    expect(code).toBe(0);
    expect(stdoutText).toContain("qualification=<stage>");
    expect(stdoutText).toContain("qualificationStage");
  });

  test("G1: unstaged and ladder-pinned rels keep text output byte-identical", async () => {
    expect(await runTextExpose(PLAIN)).toBe(0);
    expectUnflaggedText();

    for (const stage of ["validated", "candidate", "production"] as const) {
      writeStage(PLAIN, "pin", stage);
      expect(await runTextExpose(PLAIN)).toBe(0);
      expectUnflaggedText();
    }
  });

  test("G1: unstaged and ladder-pinned rels keep json output byte-identical", async () => {
    expect(await runJsonExpose(PLAIN)).toBe(0);
    expectUnflaggedJson();

    for (const stage of ["validated", "candidate", "production"] as const) {
      writeStage(PLAIN, "pin", stage);
      expect(await runJsonExpose(PLAIN)).toBe(0);
      expectUnflaggedJson();
    }
  });

  test("G2: alias targets stay unflagged even when the alias string has a pin row", async () => {
    writeStage("fast", "pin", "degraded");

    expect(await runTextExpose("fast")).toBe(0);
    expectUnflaggedText();

    expect(await runJsonExpose("fast")).toBe(0);
    expectUnflaggedJson();
  });

  test("G3: apply errors print no qualification output", async () => {
    const code = await runTextExpose(GLM, startedResult("boom"));

    expect(code).toBe(1);
    expect(stderrText).toBe("expose: boom\n");
    expect(stdoutText).toBe("");
    expect(`${stdoutText}${stderrText}`).not.toContain("qualification");
  });
});
