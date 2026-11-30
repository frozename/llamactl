// Part of #517 — RED tests pinning relative-spelling normalization in the keep-alive exclusive-group gate and recorded row group.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { keepAlive } from "@llamactl/core";
import { configSchema } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import {
  openResidencyOperationStore,
  type ResidencyStateRecord,
} from "../../remote/src/residency/store.js";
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
const RAW_REL_TARGET = `./${GLM_REL}`;
const REFUSAL = `residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready`;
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
function seedState(model: string, target: ResidencyState, opts: { group?: string } = {}): void {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    for (const to of seedPathTo(target)) {
      const result = store.transitionResidencyState({
        fenceToken: fence.fenceToken,
        model,
        ...(to === "loading" && opts.group !== undefined ? { group: opts.group } : {}),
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

function seedReady(model: string): void {
  seedState(model, "ready", { group: GROUP });
}

function readRow(model: string): ResidencyStateRecord | null {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    return store.getResidencyState(model);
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

function stateName(state: ReturnType<typeof keepAlive.readKeepAliveState>): string | undefined {
  return state?.state;
}

async function raceWorkerExit(worker: Promise<number>): Promise<number> {
  return await Promise.race([
    worker,
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => {
        reject(new Error("keep-alive worker did not exit within 10s"));
      }, 10_000);
    }),
  ]);
}

// Drives one in-process worker until it records one of `states`, then writes
// its stop file and waits for cleanup. Assertions stay outside this helper so
// even a RED failure cannot leave the loop running.
async function driveWorker(
  target: string,
  states: readonly string[],
  onObserved?: () => void,
): Promise<{
  state: ReturnType<typeof keepAlive.readKeepAliveState>;
  exitCode: number | undefined;
  exitError: unknown;
}> {
  // Bun's `typeof fetch` carries a preconnect property, so a bare arrow is
  // not assignable; Object.assign keeps the call signature without a cast.
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign((): Promise<Response> => Promise.reject(new Error("connection refused")), {
      preconnect: (): void => undefined,
    }),
  );
  let state = keepAlive.readKeepAliveState();
  let exitCode: number | undefined;
  let exitError: unknown;
  const worker = runKeepAlive(["worker", target, "--interval=1", "--max-backoff=1"]);
  try {
    for (let i = 0; i < 300 && !states.includes(stateName(state) ?? ""); i += 1) {
      await keepAlive.sleepWithAbort(0.01);
      state = keepAlive.readKeepAliveState();
    }
    onObserved?.();
    writeFileSync(keepAlive.keepAliveStopFile(), "");
    try {
      exitCode = await raceWorkerExit(worker);
    } catch (error: unknown) {
      exitError = error;
    }
  } finally {
    writeFileSync(keepAlive.keepAliveStopFile(), "");
    fetchSpy.mockRestore();
  }
  return { state, exitCode, exitError };
}

async function expectStartRefusal(target: string): Promise<void> {
  seedReady("qwen-prod");
  const { result, stderr } = await runStartHermetic(["start", target]);
  expect(result).toBe(1);
  expect(stderr).toContain(`keep-alive start: ${REFUSAL}\n`);
  expect(stderr).not.toContain("Cannot determine bin path");
  expect(existsSync(markerPath)).toBe(false);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-keepalive-group-rel-"));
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

describe("#517 keep-alive relative-spelling normalization", () => {
  // Kills: the launch gate matching only the literal spelling — a leading
  // `./` misses the catalog row, so the occupied-group check never runs.
  test("N1: a leading-dot-slash spelling of the occupied rel refuses before any spawn", async () => {
    await expectStartRefusal(RAW_REL_TARGET);
  }, 20_000);

  // Kills: normalization that handles `./` but preserves duplicate interior
  // separators — the catalog row still misses and the gate is skipped.
  test("N2: a doubled-slash spelling of the occupied rel refuses before any spawn", async () => {
    await expectStartRefusal(GLM_REL.replace("GLM-5.3-Flash-AJ-GGUF/", "GLM-5.3-Flash-AJ-GGUF//"));
  }, 20_000);

  // Kills: normalization that collapses separators but not interior `.` or
  // `..` segments — this spelling still names the same file under the root.
  test("N3: an interior-dot-dot spelling of the occupied rel refuses before any spawn", async () => {
    await expectStartRefusal(
      "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/../AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf",
    );
  }, 20_000);

  // Kills: normalization rooted at the process cwd instead of the models
  // root — `../models/<rel>` is still inside the models root spelling space.
  test("N4: a models-root-relative parent spelling of the occupied rel refuses before any spawn", async () => {
    await expectStartRefusal(`../models/${GLM_REL}`);
  }, 20_000);

  // Kills: returning before the profile-switch check when the literal
  // spelling has no catalog row — normalization must expose the catalog
  // group and the in-flight switch refusal must name the canonical rel.
  test("N5: a leading-dot-slash spelling refuses while a profile switch is in flight", async () => {
    seedSwitchOp();
    const { result, stderr } = await runStartHermetic(["start", RAW_REL_TARGET]);
    expect(result).toBe(1);
    expect(stderr).toContain(
      `keep-alive start: residency lifecycle refused ${GLM_REL}: profile switch in flight on this node; retry after it settles`,
    );
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Kills: runWorker passing the unnormalized rel to beforeStart — the gate
  // misses the catalog row and the worker reaches start-failed instead of
  // recording the occupied-group start-refused transition.
  test("N6: the worker gate normalizes the spelling and records start-refused", async () => {
    seedReady("qwen-prod");
    const run = await driveWorker(RAW_REL_TARGET, ["start-refused"]);

    const log = readFileSync(keepAlive.keepAliveLogFile(), "utf8");
    expect(run.exitError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(stateName(run.state)).toBe("start-refused");
    expect(log).toContain(`reason=${REFUSAL}`);
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Kills: resolving the catalog group from the unnormalized worker rel —
  // the row is keyed by the raw target but its group must come from the
  // canonical catalog rel on both the failed start and the cleanup stop.
  test("N7: the recorded raw-target row carries the canonical catalog group", async () => {
    seedState("other", "downloaded");
    let duringRow: ResidencyStateRecord | null = null;
    const run = await driveWorker(RAW_REL_TARGET, ["start-failed"], () => {
      duringRow = readRow(RAW_REL_TARGET);
    });

    const afterRow = readRow(RAW_REL_TARGET);
    expect(run.exitError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(stateName(run.state)).toBe("start-failed");
    expect(duringRow).toMatchObject({ model: RAW_REL_TARGET, state: "failed", group: GROUP });
    expect(afterRow).toMatchObject({ state: "downloaded", group: GROUP });
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Guard: a spelling that escapes the models root is not a catalog rel,
  // even when normalization is added; it keeps the unchanged start error.
  test("G1: a spelling escaping the models root falls through to the unchanged start path", async () => {
    seedReady("qwen-prod");
    const { result, stderr } = await runStartHermetic(["start", `../elsewhere/${GLM_REL}`]);
    expect(result).toBe(1);
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(stderr).toContain("Cannot determine bin path for supervisor");
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Guard: normalization must not invent a catalog row for an uncatalogued
  // gguf; it has no residency group and falls through exactly as before.
  test("G2: an uncatalogued leading-dot-slash gguf falls through to the unchanged start path", async () => {
    seedReady("qwen-prod");
    const { result, stderr } = await runStartHermetic([
      "start",
      "./Uncatalogued-GGUF/uncatalogued-Q4_K_M.gguf",
    ]);
    expect(result).toBe(1);
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(stderr).toContain("Cannot determine bin path for supervisor");
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Guard: the canonical spelling's occupied-group refusal is unchanged.
  test("G3: the canonical rel still refuses with the canonical rel as the id", async () => {
    seedReady("qwen-prod");
    const { result, stderr } = await runStartHermetic(["start", GLM_REL]);
    expect(result).toBe(1);
    expect(stderr).toContain(`keep-alive start: ${REFUSAL}\n`);
    expect(stderr).not.toContain("Cannot determine bin path");
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Guard: ignoreModel remains the raw keep-alive target. Normalizing it too
  // would fail to ignore this row and record start-refused against itself.
  test("G4: the worker ignores its own raw-target ready row and reaches start-failed", async () => {
    seedReady(RAW_REL_TARGET);
    const run = await driveWorker(RAW_REL_TARGET, ["start-failed", "start-refused"]);

    const log = readFileSync(keepAlive.keepAliveLogFile(), "utf8");
    expect(run.exitError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(stateName(run.state)).toBe("start-failed");
    expect(stateName(run.state)).not.toBe("start-refused");
    expect(log).not.toContain("start-refused rel=");
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);
});
