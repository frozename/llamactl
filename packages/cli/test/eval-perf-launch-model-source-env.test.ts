// Part of #517. RED pins for the eval perf --launch model-source environment
// refusal: llama-server still reads LLAMA_ARG_MODEL_URL/-HF_REPO/-DOCKER_REPO
// when argv omits -mu/-hf/-dr, so a launched engine could otherwise load an
// artifact other than --gguf.

import type { ModelSpec } from "@llamactl/eval";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { EvalPerfLaunchDeps } from "../src/commands/eval-perf-launch.js";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import * as evalCmd from "../src/commands/eval.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const LOOPBACK_URL = "http://127.0.0.1:18080";
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
const BOOT_ENV_KEYS = [
  "LLAMA_CPP_MODELS",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMA_CPP_ROOT",
  "DEV_STORAGE",
  "LLAMACTL_TEST_PROFILE",
] as const;
const MODEL_SOURCE_ENV_KEYS = [
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
  "LLAMA_ARG_MODEL",
  "LLAMA_ARG_HF_FILE",
] as const;
const ENV_KEYS = [...BOOT_ENV_KEYS, ...MODEL_SOURCE_ENV_KEYS] as const;
const MODEL_SOURCE_CASES = [
  ["LLAMA_ARG_MODEL_URL", "https://example.invalid/secret-model.gguf"],
  ["LLAMA_ARG_HF_REPO", "secret-org/secret-repo"],
  ["LLAMA_ARG_DOCKER_REPO", "secret/docker:tag"],
] as const;
const OWNED_FLAG_REFUSAL =
  "--flags cannot carry -m with --launch; the launched llama-server takes its model from --gguf and its plain-HTTP listen address from --url";

let tmpDir = "";
let binPath = "";
let outsideGgufPath = "";
let storePath = "";
let savedEnv: Record<string, string | undefined> = {};

interface LaunchHarness {
  calls: string[];
  fetchedUrls: string[];
}

function modelsRoot(): string {
  const root = process.env["LLAMA_CPP_MODELS"];
  if (root === undefined) throw new Error("expected LLAMA_CPP_MODELS");
  return root;
}

function glmPath(): string {
  return join(modelsRoot(), GLM_REL);
}

function writeGlm(): string {
  const path = glmPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "fake glm gguf");
  return path;
}

function seedReady(model: string): void {
  mkdirSync(dirname(storePath), { recursive: true });
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    for (const to of ["downloaded", "loading", "warming", "ready"] as const) {
      const result = store.transitionResidencyState({
        fenceToken: fence.fenceToken,
        model,
        ...(to === "loading" ? { group: GROUP } : {}),
        to,
        expectedVersion: store.getResidencyState(model)?.version ?? 0,
        nowMs: NOW,
      });
      expect(result.ok).toBe(true);
    }
  } finally {
    store.close();
  }
}

function inputUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function sseResponse(payload: Record<string, unknown>): Response {
  const text = `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`;
  return new Response(text, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function completionResponse(chat: boolean): Response {
  const choice: Record<string, unknown> = chat ? { delta: { content: "ok" } } : { text: "ok" };
  return sseResponse({
    choices: [choice],
    usage: { prompt_tokens: 1, completion_tokens: 2 },
    timings: {
      prompt_n: 1,
      prompt_per_second: 900,
      predicted_n: 2,
      predicted_per_second: 50,
    },
  });
}

function installEndToEndHarness(): LaunchHarness {
  let up = false;
  let now = 0;
  let ensureCount = 0;
  const calls: string[] = [];
  const fetchedUrls: string[] = [];

  const ensure = (_spec: ModelSpec): ReturnType<EvalPerfLaunchDeps["ensure"]> => {
    calls.push("ensure");
    ensureCount += 1;
    up = true;
    now += ensureCount === 1 ? 1500 : 400;
    return Promise.resolve({ owned: true, proc: null });
  };
  const teardown = (): Promise<void> => {
    calls.push("teardown");
    up = false;
    return Promise.resolve();
  };

  const fetchImpl = ((input: string | URL | Request): Promise<Response> => {
    const url = inputUrl(input);
    fetchedUrls.push(url);
    if (!up) return Promise.reject(new TypeError("connection refused"));
    if (url.endsWith("/health")) {
      return Promise.resolve(Response.json({ status: "ok" }, { status: 200 }));
    }
    if (url.endsWith("/v1/models")) {
      return Promise.resolve(Response.json({ object: "list", data: [] }));
    }
    if (url.endsWith("/v1/completions")) {
      return Promise.resolve(completionResponse(false));
    }
    if (url.endsWith("/v1/chat/completions")) {
      return Promise.resolve(completionResponse(true));
    }
    return Promise.resolve(new Response("engine unavailable", { status: 503 }));
  }) as typeof fetch;

  evalCmd.__setEvalPerfTestSeams({
    platform: "darwin",
    fetchImpl,
    readFile: (path: string) => Promise.reject(new Error(`unexpected proc read: ${path}`)),
    procPidRusage: () => 0,
    provenanceReaders: {
      sha256File: () => "ab".repeat(32),
      engineVersion: () => ({ version: "b9000", commit: "abc1234" }),
      hostname: () => "h1",
    },
    clock: { now: () => now },
    launch: { ensure, teardown },
  });
  return { calls, fetchedUrls };
}

function perfArgv(ggufPath: string): string[] {
  return [
    "perf",
    "--db",
    join(tmpDir, "perf.sqlite"),
    "--suite",
    "perf-quick",
    "--run-id",
    "r1",
    "--url",
    LOOPBACK_URL,
    "--engine",
    "llamacpp",
    "--model",
    "m",
    "--binary",
    binPath,
    "--gguf",
    ggufPath,
    "--launch",
  ];
}

function envRefusalLine(name: string): string {
  return `eval perf: --launch cannot run with ${name} set in the environment; llama-server reads it when -mu/-hf/-dr are missing from argv and would load an artifact other than --gguf`;
}

async function runLaunch(
  ggufPath = outsideGgufPath,
  extra: readonly string[] = [],
): Promise<{ result: number; stderr: string; harness: LaunchHarness }> {
  const harness = installEndToEndHarness();
  const { result, stderr } = await captureProcessStreams(() =>
    evalCmd.runEval([...perfArgv(ggufPath), ...extra]),
  );
  return { result, stderr, harness };
}

function ensureCallCount(harness: LaunchHarness): number {
  return harness.calls.filter((call) => call === "ensure").length;
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "llamactl-eval-perf-launch-model-source-env-"));
  binPath = join(tmpDir, "llama-server");
  outsideGgufPath = join(tmpDir, "m.gguf");
  storePath = join(tmpDir, "residency", "operations.sqlite");
  writeFileSync(binPath, "fake llama-server");
  writeFileSync(outsideGgufPath, "fake gguf");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["LLAMA_CPP_MODELS"] = join(tmpDir, "models");
  process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
  for (const key of ["LLAMA_CPP_ROOT", "DEV_STORAGE", "LLAMACTL_TEST_PROFILE"] as const) {
    Reflect.deleteProperty(process.env, key);
  }
  for (const key of MODEL_SOURCE_ENV_KEYS) Reflect.deleteProperty(process.env, key);
});

afterEach(() => {
  evalCmd.__resetEvalPerfTestSeams();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = "";
});

describe("#517 eval perf --launch model-source environment", () => {
  test.each(MODEL_SOURCE_CASES)("R1: refuses when %s is set", async (name, value) => {
    process.env[name] = value;

    const { result, stderr, harness } = await runLaunch();

    expect(result).toBe(1);
    expect(stderr).toContain(`${envRefusalLine(name)}\n`);
    expect(stderr).not.toContain(value);
    expect(ensureCallCount(harness)).toBe(0);
    expect(harness.fetchedUrls).toEqual([]);
    expect(existsSync(join(tmpDir, "perf.sqlite"))).toBe(false);
  });

  test("R2: reports LLAMA_ARG_MODEL_URL before LLAMA_ARG_DOCKER_REPO", async () => {
    process.env["LLAMA_ARG_MODEL_URL"] = "https://example.invalid/secret-model.gguf";
    process.env["LLAMA_ARG_DOCKER_REPO"] = "secret/docker:tag";

    const { result, stderr } = await runLaunch();

    expect(result).toBe(1);
    expect(stderr).toContain(`${envRefusalLine("LLAMA_ARG_MODEL_URL")}\n`);
    expect(stderr).not.toContain(envRefusalLine("LLAMA_ARG_DOCKER_REPO"));
  });

  test("R3: the env refusal precedes the residency gate", async () => {
    seedReady("qwen-prod");
    process.env["LLAMA_ARG_HF_REPO"] = "secret-org/secret-repo";

    const { result, stderr } = await runLaunch(writeGlm());

    expect(result).toBe(1);
    expect(stderr).toContain(`${envRefusalLine("LLAMA_ARG_HF_REPO")}\n`);
    expect(stderr).not.toContain("ExclusiveGroupOccupied");
  });

  test("G1: an empty LLAMA_ARG_HF_REPO still launches", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "";

    const { result, harness } = await runLaunch();

    expect(result).toBe(0);
    expect(ensureCallCount(harness)).toBeGreaterThan(0);
  });

  test("G2: LLAMA_ARG_MODEL and LLAMA_ARG_HF_FILE still launch", async () => {
    process.env["LLAMA_ARG_MODEL"] = "secret-model-path";
    process.env["LLAMA_ARG_HF_FILE"] = "secret-file.gguf";

    const { result, harness } = await runLaunch();

    expect(result).toBe(0);
    expect(ensureCallCount(harness)).toBeGreaterThan(0);
  });

  test("G3: validateLaunch still refuses an owned -m flag first", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "secret-org/secret-repo";

    const { result, stderr } = await runLaunch(outsideGgufPath, ["--flags=-m /o.gguf"]);

    expect(result).toBe(1);
    expect(stderr).toContain(`eval perf: ${OWNED_FLAG_REFUSAL}\n`);
  });
});
