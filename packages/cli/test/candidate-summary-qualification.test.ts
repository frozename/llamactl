// Part of #518
import { type candidateTest, qualificationOverrides } from "@llamactl/core";
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as candidateCmd from "../src/commands/candidate.js";
import {
  __resetTestSeams,
  __setTestSeams,
  EMPTY_GLOBALS,
  resetGlobals,
  setGlobals,
} from "../src/dispatcher.js";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const REPO = "acme/Demo-GGUF";
const FILE = "Demo-Q4_K_M.gguf";
const REL = "Demo-GGUF/Demo-Q4_K_M.gguf";
const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";

const ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_BIN",
  "LLAMA_CPP_SRC",
  "LLAMA_CPP_MACHINE_PROFILE",
  "LOCAL_AI_RECOMMENDATIONS_SOURCE",
  "LOCAL_AI_HF_BIN",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
] as const;

type Stage = "experimental" | "candidate" | "validated" | "production" | "degraded";

type SubscribeHandlers = {
  onData: (e: unknown) => void;
  onError: (e: unknown) => void;
  onComplete: () => void;
  onStarted?: () => void;
};

let tmp = "";
let qualificationOverridesFile = "";
let savedEnv: Record<string, string | undefined> = {};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-candidate-summary-"));
  for (const dir of ["workloads", "models", "runtime", "bin", "dev"]) {
    mkdirSync(join(tmp, dir), { recursive: true });
  }
  const hf = join(tmp, "hf");
  writeFileSync(hf, "#!/bin/sh\nexit 0\n");
  chmodSync(hf, 0o755);
  qualificationOverridesFile = join(tmp, "qualification-overrides.tsv");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: join(tmp, "workloads"),
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LOCAL_AI_RUNTIME_DIR: join(tmp, "runtime"),
    LLAMA_CPP_MODELS: join(tmp, "models"),
    LLAMA_CPP_BIN: join(tmp, "bin"),
    LLAMA_CPP_SRC: join(tmp, "llama.cpp-src-missing"),
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LOCAL_AI_RECOMMENDATIONS_SOURCE: "off",
    LOCAL_AI_HF_BIN: hf,
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: qualificationOverridesFile,
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "curated-models.tsv"),
  });
  setGlobals(EMPTY_GLOBALS);
});

afterEach(() => {
  for (const key of ENV_KEYS) restoreEnv(key, savedEnv[key]);
  __resetTestSeams();
  resetGlobals();
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  qualificationOverridesFile = "";
});

function writeStage(rel: string, action: "pin" | "applied", stage: Stage): void {
  qualificationOverrides.writeQualificationOverride(qualificationOverridesFile, {
    rel,
    action,
    stage,
    author: "t",
    reason: "t",
  });
}

function clearStages(): void {
  rmSync(qualificationOverridesFile, { force: true });
}

function candidateFixture(
  overrides: Partial<candidateTest.CandidateTestResult> = {},
): candidateTest.CandidateTestResult {
  return {
    repo: REPO,
    file: FILE,
    rel: REL,
    machine: "macbook-pro-48g",
    mode: "text",
    ctx: "32768",
    build: "unknown",
    curatedAdded: true,
    pull: {
      repo: REPO,
      file: FILE,
      rel: REL,
      target: join(tmp, "models", "Demo-GGUF"),
      wasMissing: true,
      requestedFiles: [FILE],
      mmproj: null,
      code: 0,
    },
    preset: { ran: false, reason: "llama-bench binary not found" },
    vision: { ran: false, reason: "Not multimodal" },
    compare: [],
    ...overrides,
  };
}

function exported(name: string): unknown {
  const fn = (candidateCmd as unknown as Record<string, unknown>)[name];
  expect(typeof fn).toBe("function");
  return fn;
}

function formatSummary(result: candidateTest.CandidateTestResult): string {
  const fn = exported("formatCandidateSummary") as (
    result: candidateTest.CandidateTestResult,
  ) => string;
  return fn(result);
}

function formatSummaryWithStage(
  result: candidateTest.CandidateTestResult,
  stage: "experimental" | "degraded" | undefined,
): string {
  const fn = exported("formatCandidateSummary") as (
    result: candidateTest.CandidateTestResult,
    stage?: "experimental" | "degraded",
  ) => string;
  return fn(result, stage);
}

function summaryStage(rel: string): string | undefined {
  const fn = exported("candidateSummaryStage") as (rel: string) => string | undefined;
  return fn(rel);
}

function expectInsertedStage(stage: "experimental" | "degraded"): void {
  const fixture = candidateFixture();
  const plain = formatSummary(fixture);
  const flagged = formatSummaryWithStage(fixture, stage);
  const expectedLines = plain.split("\n");
  expectedLines.splice(1, 0, `qualification=${stage}`);
  expect(flagged).toBe(expectedLines.join("\n"));
  const lines = flagged.split("\n");
  expect(lines[0]).toBe(`rel=${REL}`);
  expect(lines[1]).toBe(`qualification=${stage}`);
  expect(lines[2]).toStartWith("machine=");
}

async function invoke(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const { result, stdout, stderr } = await captureProcessStreams(() =>
    candidateCmd.runCandidate(args),
  );
  return { code: result, stdout, stderr };
}

function expectNoSummaryQualification(stdout: string): void {
  const compareAt = stdout.indexOf("compare:");
  expect(compareAt).toBeGreaterThanOrEqual(0);
  const beforeCompare = stdout.slice(0, compareAt).split("\n");
  expect(beforeCompare.some((line) => line.startsWith("qualification="))).toBe(false);
}

function remoteResult(): candidateTest.CandidateTestResult {
  const fixture = candidateFixture({ repo: "x/GLM", file: "f.gguf", rel: GLM });
  return {
    ...fixture,
    pull: { ...fixture.pull, repo: "x/GLM", file: "f.gguf", rel: GLM },
  };
}

function candidateTestClient(result: candidateTest.CandidateTestResult): NodeClient {
  return new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop !== "candidateTestRun") return undefined;
        return {
          subscribe: (
            _input: unknown,
            handlers: SubscribeHandlers,
          ): { unsubscribe: () => void } => {
            queueMicrotask(() => {
              handlers.onData({ type: "done-candidate-test", result });
              handlers.onComplete();
            });
            return {
              unsubscribe(): void {
                return;
              },
            };
          },
        };
      },
    },
  ) as NodeClient;
}

describe("#518 candidate test summary qualification", () => {
  test("S1: the pure summary inserts qualification=experimental after rel", () => {
    expectInsertedStage("experimental");
  });

  test("S2: the pure summary inserts qualification=degraded after rel", () => {
    expectInsertedStage("degraded");
  });

  test("S3: candidateSummaryStage resolves catalog, applied, pin, and unstaged rels", () => {
    expect(summaryStage(GLM)).toBe("experimental");

    writeStage(REL, "pin", "degraded");
    expect(summaryStage(REL)).toBe("degraded");

    clearStages();
    writeStage(REL, "applied", "experimental");
    expect(summaryStage(REL)).toBe("experimental");

    clearStages();
    for (const stage of ["validated", "candidate", "production"] as const) {
      writeStage(REL, "pin", stage);
      expect(summaryStage(REL)).toBeUndefined();
    }
    expect(summaryStage("unknown/rel.gguf")).toBeUndefined();
  });

  test("S4: local candidate test prints the pinned experimental stage after rel", async () => {
    writeStage(REL, "pin", "experimental");

    const result = await invoke(["test", REPO, FILE]);

    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines.slice(0, 2)).toEqual([`rel=${REL}`, "qualification=experimental"]);
    expect(lines[2]).toStartWith("machine=");
  });

  test("S5: local candidate test prints an applied degraded stage after rel", async () => {
    writeStage(REL, "applied", "degraded");

    const result = await invoke(["test", REPO, FILE]);

    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines[0]).toBe(`rel=${REL}`);
    expect(lines[1]).toBe("qualification=degraded");
    expect(lines[2]).toStartWith("machine=");
  });

  test("S6: candidate help documents the summary rel and qualification lines", async () => {
    const result = await invoke(["--help"]);

    expect(result.code).toBe(0);
    const start = result.stdout.indexOf("  test <hf-repo>");
    expect(start).toBeGreaterThanOrEqual(0);
    const testBlock = result.stdout.slice(start);
    expect(testBlock).toContain("qualification=<stage>");
    expect(testBlock).toContain("rel=<rel>");
  });

  test("G1: an undefined stage argument leaves the pure summary byte-identical", () => {
    const fixture = candidateFixture();
    const plain = formatSummary(fixture);
    const explicitUndefined = formatSummaryWithStage(fixture, undefined);

    expect(explicitUndefined).toBe(plain);
    expectNoSummaryQualification(plain);
  });

  test("G2: unstaged and promotable pinned rels keep the local summary unchanged", async () => {
    const unstaged = await invoke(["test", REPO, FILE]);
    expect(unstaged.code).toBe(0);
    expectNoSummaryQualification(unstaged.stdout);

    for (const stage of ["validated", "candidate", "production"] as const) {
      writeStage(REL, "pin", stage);
      const result = await invoke(["test", REPO, FILE]);
      expect(result.code).toBe(0);
      expectNoSummaryQualification(result.stdout);
    }
  });

  test("G3: local --json keeps the result shape unchanged for a pinned experimental rel", async () => {
    writeStage(REL, "pin", "experimental");

    const result = await invoke(["test", REPO, FILE, "--json"]);

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed["rel"]).toBe(REL);
    expect(Object.hasOwn(parsed, "qualificationStage")).toBe(false);
  });

  test("G4: remote summaries never apply the caller's node-local stages", async () => {
    const cfg = configSchema.freshConfig();
    cfg.clusters[0]!.nodes.push({ name: "gpu1", endpoint: "https://gpu1.lan:7843" });
    __setTestSeams({ config: cfg, nodeClient: candidateTestClient(remoteResult()) });
    setGlobals({ nodeName: "gpu1", contextName: null, configPath: null });

    const result = await invoke(["test", "x/GLM", "f.gguf"]);

    expect(result.code).toBe(0);
    expectNoSummaryQualification(result.stdout);
  });
});
