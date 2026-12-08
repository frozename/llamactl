// Part of #517
// RED tests pinning the keep-alive refusal when llama-server model-source
// environment variables would make the engine load a different model than the
// target rel the exclusive residency-group gate checks. At the pinned base
// runStart falls through to "Cannot determine bin path for supervisor", and
// the worker reaches start-failed through the 0.0.0.0 bind refusal. Post-fix
// runStart refuses a non-empty LLAMA_ARG_MODEL_URL / LLAMA_ARG_HF_REPO /
// LLAMA_ARG_DOCKER_REPO before the bin/entry check, and the worker records
// start-refused before every start or restart. Everything is hermetic: temp
// dirs, a marker llama-server that must never run, a real seeded residency
// store, process.argv truncated so the base can never spawn a detached
// worker, and a rejecting fetch mock.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { keepAlive } from "@llamactl/core";
import { configSchema } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import { runKeepAlive } from "../src/commands/keepAlive.js";
import { __resetTestSeams, __setTestSeams, resetGlobals } from "../src/dispatcher.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
const SUFFIX =
  "is set in the environment; llama-server would take its model from it instead of the target rel the #517 exclusive residency-group gate checks";
const MODEL_SOURCE_ENV_NAMES = [
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
];

const ENV_KEYS = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_LOGS",
  "LLAMACTL_CONFIG",
  "LLAMACTL_RESIDENCY_STORE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_BIN",
  "LLAMA_CPP_HOST",
  "LLAMA_CPP_PORT",
  "LLAMA_CPP_MACHINE_PROFILE",
  "LOCAL_AI_SOURCE_MODEL",
  "LOCAL_AI_PRESET_MACBOOK_PRO_48G_BEST_MODEL",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_PRESET_OVERRIDES_FILE",
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
  "LLAMA_ARG_MODEL",
  "LLAMA_ARG_HF_FILE",
] as const;

let tmp = "";
let storePath = "";
let markerPath = "";
let savedEnv: Record<string, string | undefined> = {};

function seedPathTo(target: ResidencyState): ResidencyState[] {
  switch (target) {
    case "downloaded":
      return ["downloaded"];
    case "loading":
      return ["downloaded", "loading"];
    case "warming":
      return ["downloaded", "loading", "warming"];
    case "ready":
      return ["downloaded", "loading", "warming", "ready"];
    case "draining":
      return ["downloaded", "loading", "warming", "ready", "draining"];
    case "unloading":
      return ["downloaded", "loading", "warming", "ready", "draining", "unloading"];
    case "failed":
      return ["downloaded", "loading", "failed"];
    case "unavailable":
      throw new Error(`no seed path to residency state ${target}`);
  }
}

// Same real-store seeding rule as the residency suites: claim under the
// apply-profile owner and walk legal edges, group on the loading hop only.
function seedReady(model: string): void {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    for (const to of seedPathTo("ready")) {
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

// Truncating argv leaves process.argv[1] undefined, so the base runStart
// path stops at "Cannot determine bin path for supervisor" and can never
// spawn a detached worker.
async function runStartHermetic(
  args: string[],
): Promise<{ result: number; stdout: string; stderr: string }> {
  const savedArgv = process.argv;
  process.argv = [process.argv[0]!];
  try {
    return await captureProcessStreams(() => runKeepAlive(args));
  } finally {
    process.argv = savedArgv;
  }
}

function stateName(state: ReturnType<typeof keepAlive.readKeepAliveState>): string | undefined {
  return state?.state;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-keepalive-model-source-env-"));
  const devStorage = join(tmp, "dev-storage");
  const runtimeDir = join(tmp, "runtime");
  const modelsDir = join(tmp, "models");
  const binDir = join(tmp, "bin");
  storePath = join(tmp, "residency", "operations.sqlite");
  markerPath = join(tmp, "marker");
  mkdirSync(devStorage, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const modelPath = join(modelsDir, GLM_REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "");
  const serverPath = join(binDir, "llama-server");
  writeFileSync(serverPath, `#!/bin/sh\necho ran >> "${markerPath}"\nexit 1\n`);
  chmodSync(serverPath, 0o755);
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    DEV_STORAGE: devStorage,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMA_CPP_LOGS: join(tmp, "logs"),
    LLAMACTL_CONFIG: join(tmp, "config", "llamactl.yaml"),
    LLAMACTL_RESIDENCY_STORE: storePath,
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "missing-custom-catalog.tsv"),
    LLAMA_CPP_MODELS: modelsDir,
    LLAMA_CPP_BIN: binDir,
    LLAMA_CPP_HOST: "0.0.0.0",
    LLAMA_CPP_PORT: "65534",
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(tmp, "missing-preset-overrides.tsv"),
  });
  for (const key of [
    "LOCAL_AI_SOURCE_MODEL",
    "LOCAL_AI_PRESET_MACBOOK_PRO_48G_BEST_MODEL",
    "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
    "LLAMA_ARG_MODEL_URL",
    "LLAMA_ARG_HF_REPO",
    "LLAMA_ARG_DOCKER_REPO",
    "LLAMA_ARG_MODEL",
    "LLAMA_ARG_HF_FILE",
  ]) {
    Reflect.deleteProperty(process.env, key);
  }
  __setTestSeams({ config: configSchema.freshConfig() });
  resetGlobals();
});

afterEach(() => {
  __resetTestSeams();
  resetGlobals();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("#517 keep-alive model-source environment refusal", () => {
  // Kills: no env-model-source gate in runStart, or a gate placed after the
  // bin/entry check — the base prints "Cannot determine bin path for
  // supervisor" instead of the environment refusal.
  test.each(MODEL_SOURCE_ENV_NAMES)(
    "R1: %s refuses keep-alive start before the bin-path check",
    async (name) => {
      process.env[name] = "non-empty-model-source";
      const { result, stderr } = await runStartHermetic(["start", GLM_REL]);
      expect(result).toBe(1);
      expect(stderr).toContain(`keep-alive start: ${name} ${SUFFIX}\n`);
      expect(stderr).not.toContain("Cannot determine bin path");
      expect(existsSync(markerPath)).toBe(false);
      expect(existsSync(keepAlive.keepAlivePidFile())).toBe(false);
    },
    20_000,
  );

  // Kills: a --json refusal written to stderr or shaped differently from the
  // agent's keepAliveStart reply. The startsWith assertion comes first so the
  // base fails by assertion rather than by a JSON.parse throw.
  test("R2: --json prints the env refusal payload on stdout", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "org/model";
    const { result, stdout } = await runStartHermetic(["start", GLM_REL, "--json"]);
    expect(result).toBe(1);
    expect(stdout.trim().startsWith("{")).toBe(true);
    expect(JSON.parse(stdout)).toEqual({
      ok: false,
      pid: null,
      error: `keep-alive start: LLAMA_ARG_HF_REPO ${SUFFIX}`,
    });
  }, 20_000);

  // Kills: resolving the target before consulting the environment — even an
  // unresolvable alias would launch a model selected by LLAMA_ARG_MODEL_URL,
  // so the env refusal must not depend on target resolution.
  test("R3: an unresolvable target still refuses when LLAMA_ARG_MODEL_URL is set", async () => {
    process.env["LLAMA_ARG_MODEL_URL"] = "https://example.invalid/model.gguf";
    const { result, stderr } = await runStartHermetic(["start", "no-such-alias"]);
    expect(result).toBe(1);
    expect(stderr).toContain(`keep-alive start: LLAMA_ARG_MODEL_URL ${SUFFIX}\n`);
    expect(stderr).not.toContain("Cannot determine bin path");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(keepAlive.keepAlivePidFile())).toBe(false);
  }, 20_000);

  // Kills: runWorker not passing the env-source check in beforeStart — at the
  // base the bind refusal yields start-failed and the worker log never records
  // start-refused.
  test("R4: the worker re-checks the env gate and records start-refused", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "org/model";
    // Bun's `typeof fetch` carries a preconnect property, so a bare arrow is
    // not assignable; Object.assign keeps the call signature without a cast.
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign((): Promise<Response> => Promise.reject(new Error("connection refused")), {
        preconnect: (): void => undefined,
      }),
    );
    let state = keepAlive.readKeepAliveState();
    try {
      const worker = runKeepAlive(["worker", GLM_REL, "--interval=1", "--max-backoff=1"]);
      for (let i = 0; i < 300 && stateName(state) !== "start-refused"; i += 1) {
        await keepAlive.sleepWithAbort(0.01);
        state = keepAlive.readKeepAliveState();
      }
      writeFileSync(keepAlive.keepAliveStopFile(), "");
      const code = await Promise.race([
        worker,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => {
            reject(new Error("keep-alive worker did not exit within 10s"));
          }, 10_000);
        }),
      ]);
      expect(code).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
    const log = readFileSync(keepAlive.keepAliveLogFile(), "utf8");
    expect(stateName(state)).toBe("start-refused");
    expect(log).toContain(`start-refused rel=${GLM_REL} reason=LLAMA_ARG_HF_REPO ${SUFFIX}`);
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Passes at base: an empty value is not a model source and must fall
  // through to the unchanged bin/entry check.
  test("G1: an empty LLAMA_ARG_HF_REPO falls through to the unchanged start path", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "";
    const { result, stderr } = await runStartHermetic(["start", GLM_REL]);
    expect(result).toBe(1);
    expect(stderr).toContain("Cannot determine bin path for supervisor");
    expect(stderr).not.toContain("LLAMA_ARG_HF_REPO");
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Passes at base: the two file-oriented variables are not among the three
  // remote model-source overrides this gate refuses.
  test("G2: LLAMA_ARG_MODEL and LLAMA_ARG_HF_FILE fall through to the unchanged start path", async () => {
    process.env["LLAMA_ARG_MODEL"] = "other.gguf";
    process.env["LLAMA_ARG_HF_FILE"] = "other.gguf";
    const { result, stderr } = await runStartHermetic(["start", GLM_REL]);
    expect(result).toBe(1);
    expect(stderr).toContain("Cannot determine bin path for supervisor");
    expect(stderr).not.toContain("LLAMA_ARG_MODEL ");
    expect(stderr).not.toContain("LLAMA_ARG_HF_FILE");
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Passes at base: a concrete exclusive-group refusal keeps its existing
  // precedence over the environment-source refusal.
  test("G3: the exclusive-group refusal wins over LLAMA_ARG_HF_REPO", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "org/model";
    seedReady("qwen-prod");
    const { result, stderr } = await runStartHermetic(["start", GLM_REL]);
    expect(result).toBe(1);
    expect(stderr).toContain(
      `keep-alive start: residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready\n`,
    );
    expect(stderr).not.toContain("LLAMA_ARG_HF_REPO");
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Passes at base: the duplicate-supervisor guard keeps its existing
  // precedence over every launch-path refusal.
  test("G4: an unreadable PID record still yields the duplicate refusal JSON", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "org/model";
    const record = keepAlive.keepAlivePidFile();
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, "incomplete-pid");
    const { result, stdout } = await runStartHermetic(["start", GLM_REL, "--json"]);
    expect(result).toBe(1);
    expect(JSON.parse(stdout)).toEqual({
      error: "keep-alive PID record is unreadable — refusing to start a duplicate",
      pid: null,
    });
    expect(existsSync(record)).toBe(true);
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);
});
