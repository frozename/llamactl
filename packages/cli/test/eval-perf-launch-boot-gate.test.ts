// Part of #517. RED base: fb359ad0c5a074046053fc7c3d1ae7f199a62edf.
// These cases pin the residency launch gate inside the --launch load hooks:
// a peer that becomes resident after the initial preflight must still refuse
// the warm relaunch, and an already-resident peer must refuse the cold boot.

import type { MetricValue, ModelSpec } from "@llamactl/eval";

import { listPerfRuns } from "@llamactl/eval";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { EvalPerfLaunchDeps } from "../src/commands/eval-perf-launch.js";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import { createLaunchLoadHooks, validateLaunch } from "../src/commands/eval-perf-launch.js";
import * as evalCmd from "../src/commands/eval.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const LOOPBACK_URL = "http://127.0.0.1:18080";
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
const OCCUPIED_REFUSAL = `residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready`;
const ENV_KEYS = [
  "LLAMA_CPP_MODELS",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMA_CPP_ROOT",
  "DEV_STORAGE",
  "LLAMACTL_TEST_PROFILE",
] as const;

let tmpDir = "";
let binPath = "";
let outsideGgufPath = "";
let storePath = "";
let savedEnv: Record<string, string | undefined> = {};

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

function specFor(ggufPath: string): ModelSpec {
  const validation = validateLaunch(
    { "--binary": binPath, "--gguf": ggufPath },
    {
      engine: "llamacpp",
      hostname: "127.0.0.1",
      url: LOOPBACK_URL,
      flags: null,
      model: "m",
    },
  );
  if ("error" in validation) throw new Error(validation.error);
  return validation.spec;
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

interface FakeDepsOptions {
  seedDuringFirstEnsure?: boolean;
  owned?: boolean;
}

function fakeDeps(options: FakeDepsOptions = {}): {
  calls: string[];
  deps: EvalPerfLaunchDeps;
} {
  const calls: string[] = [];
  let ensureCount = 0;
  const deps: EvalPerfLaunchDeps = {
    ensure: (_spec: ModelSpec) => {
      calls.push("ensure");
      ensureCount += 1;
      if (ensureCount === 1 && options.seedDuringFirstEnsure === true) seedReady("qwen-prod");
      return Promise.resolve({ owned: options.owned ?? true, proc: null });
    },
    teardown: () => {
      calls.push("teardown");
      return Promise.resolve();
    },
  };
  return { calls, deps };
}

interface RequiredHooks {
  cold(): Promise<void>;
  beforeWarm(): Promise<void>;
  warm(): Promise<void>;
}

function requiredHooks(launch: ReturnType<typeof createLaunchLoadHooks>): RequiredHooks {
  const { cold, beforeWarm, warm } = launch.hooks;
  if (cold === undefined || beforeWarm === undefined || warm === undefined) {
    throw new Error("expected cold, beforeWarm and warm hooks");
  }
  return {
    cold: async (): Promise<void> => {
      await cold();
    },
    beforeWarm: async (): Promise<void> => {
      await beforeWarm();
    },
    warm: async (): Promise<void> => {
      await warm();
    },
  };
}

async function expectRejection(run: Promise<unknown>, message: string): Promise<void> {
  let caught: unknown = null;
  try {
    await run;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(caught instanceof Error ? caught.message : "").toContain(message);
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

function installEndToEndHarness(): { calls: string[] } {
  let up = false;
  let now = 0;
  let ensureCount = 0;
  const calls: string[] = [];

  const ensure = (_spec: ModelSpec): ReturnType<EvalPerfLaunchDeps["ensure"]> => {
    calls.push("ensure");
    ensureCount += 1;
    if (ensureCount === 1) {
      seedReady("qwen-prod");
      up = true;
    }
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
  return { calls };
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

function metricsByName(path: string, runId: string): Map<string, MetricValue> {
  const db = new Database(path, { readonly: true });
  try {
    return new Map(listPerfRuns(db, { run_id: runId }).map((row) => [row.metric_name, row.metric]));
  } finally {
    db.close();
  }
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "llamactl-eval-perf-launch-boot-gate-"));
  binPath = join(tmpDir, "llama-server");
  outsideGgufPath = join(tmpDir, "m.gguf");
  storePath = join(tmpDir, "residency", "operations.sqlite");
  writeFileSync(binPath, "fake llama-server");
  writeFileSync(outsideGgufPath, "fake gguf");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["LLAMA_CPP_MODELS"] = join(tmpDir, "models");
  process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
  Reflect.deleteProperty(process.env, "LLAMA_CPP_ROOT");
  Reflect.deleteProperty(process.env, "DEV_STORAGE");
  Reflect.deleteProperty(process.env, "LLAMACTL_TEST_PROFILE");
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

describe("#517 eval perf --launch residency boot gate", () => {
  test("R1: the warm relaunch is gated after a peer becomes resident during the cold boot", async () => {
    const spec = specFor(writeGlm());
    const fake = fakeDeps({ seedDuringFirstEnsure: true });
    const launch = createLaunchLoadHooks(spec, fake.deps);
    const hooks = requiredHooks(launch);

    await hooks.cold();
    await hooks.beforeWarm();
    await expectRejection(hooks.warm(), OCCUPIED_REFUSAL);

    expect(fake.calls).toEqual(["ensure", "teardown"]);
    expect(launch.failure()).toContain(OCCUPIED_REFUSAL);
    expect(launch.foreign()).toBe(false);
  });

  test("R2: the cold boot is gated inside the hooks before ensure runs", async () => {
    seedReady("qwen-prod");
    const spec = specFor(writeGlm());
    const fake = fakeDeps();
    const launch = createLaunchLoadHooks(spec, fake.deps);
    const hooks = requiredHooks(launch);

    await expectRejection(hooks.cold(), OCCUPIED_REFUSAL);

    expect(fake.calls).toEqual([]);
    expect(launch.failure()).toContain(OCCUPIED_REFUSAL);
    expect(launch.foreign()).toBe(false);
  });

  test("R3: runEval fails the launch and records load_warm_ms unavailable when the warm relaunch is refused", async () => {
    const gguf = writeGlm();
    const harness = installEndToEndHarness();

    const { result, stderr } = await captureProcessStreams(() => evalCmd.runEval(perfArgv(gguf)));

    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval perf: --launch failed to start the engine at ${LOOPBACK_URL}: residency lifecycle refused ${GLM_REL}`,
    );
    expect(harness.calls.filter((call) => call === "ensure")).toHaveLength(1);
    expect(metricsByName(join(tmpDir, "perf.sqlite"), "r1").get("load_warm_ms")).toEqual({
      status: "unavailable",
      value: null,
      reason: `load_warm_ms failed: ${OCCUPIED_REFUSAL}`,
    });
  });

  test("G1: an uncatalogued gguf outside the models root is not gated by a seeded peer", async () => {
    seedReady("qwen-prod");
    const spec = specFor(outsideGgufPath);
    const fake = fakeDeps();
    const launch = createLaunchLoadHooks(spec, fake.deps);
    const hooks = requiredHooks(launch);

    await hooks.cold();
    await hooks.beforeWarm();
    await hooks.warm();

    expect(fake.calls).toEqual(["ensure", "teardown", "ensure"]);
  });

  test("G2: a missing residency store leaves cold and warm boots ungated", async () => {
    const spec = specFor(writeGlm());
    const fake = fakeDeps();
    const launch = createLaunchLoadHooks(spec, fake.deps);
    const hooks = requiredHooks(launch);

    await hooks.cold();
    await hooks.beforeWarm();
    await hooks.warm();

    expect(fake.calls).toEqual(["ensure", "teardown", "ensure"]);
  });

  test("G3: a not-owned cold boot is still foreign and keeps the existing refusal", async () => {
    const spec = specFor(writeGlm());
    const fake = fakeDeps({ owned: false });
    const launch = createLaunchLoadHooks(spec, fake.deps);
    const hooks = requiredHooks(launch);

    await expectRejection(
      hooks.cold(),
      "an engine was already serving at 127.0.0.1:18080 before --launch started one; cold/warm load is measured only for an engine eval perf starts",
    );

    expect(launch.foreign()).toBe(true);
    expect(fake.calls).toEqual(["ensure"]);
  });
});
