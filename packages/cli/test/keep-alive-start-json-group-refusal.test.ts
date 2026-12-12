// Part of #517 — RED tests pinning the `--json` form of the pre-spawn
// exclusive-group refusal in `llamactl keep-alive start`. At the pinned base
// the residency refusal is written to stderr even when `--json` is set.
// Post-fix the refusal is the same `{ ok: false, pid: null, error }` payload
// remote dispatch prints, on stdout, with stderr empty and no spawn.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { keepAlive } from "@llamactl/core";
import { configSchema } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;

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

// A nonterminal profile-switch operation and no lifecycle rows.
function seedSwitchOp(): void {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    const begun = store.beginOperation({
      fenceToken: fence.fenceToken,
      operationId: "op-switch",
      model: "profile-switch:local",
      targetState: "x",
      desiredRevision: 1,
      reservationGiB: 0,
      nowMs: NOW,
    });
    expect(begun.ok).toBe(true);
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

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-keepalive-group-"));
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

const GROUP_REFUSAL = `keep-alive start: residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready`;
const SWITCH_REFUSAL = `keep-alive start: residency lifecycle refused ${GLM_REL}: profile switch in flight on this node; retry after it settles`;

describe("#517 keep-alive start --json exclusive-group refusal", () => {
  // Kills: a --json refusal written to stderr, a payload missing ok or pid,
  // or a gate that still falls through to the detached spawn.
  test("J1: an occupied z13-large-gpu group prints the refusal payload on stdout", async () => {
    seedReady("qwen-prod");
    const { result, stdout, stderr } = await runStartHermetic(["start", GLM_REL, "--json"]);
    expect(result).toBe(1);
    expect(stderr).toBe("");
    expect(existsSync(markerPath)).toBe(false);
    expect(stdout).toBe(
      `${JSON.stringify({ ok: false, pid: null, error: GROUP_REFUSAL }, null, 2)}\n`,
    );
    expect(existsSync(keepAlive.keepAlivePidFile())).toBe(false);
  }, 20_000);

  // Kills: a --json profile-switch refusal written to stderr or shaped
  // differently from the occupied-group payload.
  test("J2: an in-flight profile switch prints the refusal payload on stdout", async () => {
    seedSwitchOp();
    const { result, stdout, stderr } = await runStartHermetic(["start", GLM_REL, "--json"]);
    expect(result).toBe(1);
    expect(stderr).toBe("");
    expect(stdout).toBe(
      `${JSON.stringify({ ok: false, pid: null, error: SWITCH_REFUSAL }, null, 2)}\n`,
    );
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Kills: gating the raw default target `current` rather than the rel
  // resolveTarget returns, or printing that refusal in text form.
  test("J3: the default target current prints the resolved rel refusal payload", async () => {
    process.env["LOCAL_AI_SOURCE_MODEL"] = GLM_REL;
    seedReady("qwen-prod");
    const { result, stdout, stderr } = await runStartHermetic(["start", "--json"]);
    expect(result).toBe(1);
    expect(stderr).toBe("");
    expect(stdout).not.toBe("");
    expect(JSON.parse(stdout)).toEqual({ ok: false, pid: null, error: GROUP_REFUSAL });
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Passes at base: text mode keeps the refusal on stderr and stdout empty.
  test("G1: text mode keeps the occupied-group refusal on stderr", async () => {
    seedReady("qwen-prod");
    const { result, stdout, stderr } = await runStartHermetic(["start", GLM_REL]);
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`${GROUP_REFUSAL}\n`);
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Passes at base: --json does not invent a refusal when no store file
  // exists; the unchanged bin/entry check remains the failure.
  test("G2: no store file falls through to the unchanged --json start path", async () => {
    const { result, stdout, stderr } = await runStartHermetic(["start", GLM_REL, "--json"]);
    expect(result).toBe(1);
    expect(stdout).not.toContain("residency lifecycle refused");
    expect(stderr).toContain("Cannot determine bin path for supervisor");
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);
});
