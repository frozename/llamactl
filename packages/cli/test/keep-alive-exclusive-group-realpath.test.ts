// Part of #517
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
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const DIR_ALIAS = "glm-alias/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const FILE_ALIAS = "aliases/glm.gguf";
const GROUP = "z13-large-gpu";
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
let modelsDir = "";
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

function useCustomCatalog(rows: readonly string[]): void {
  const catalogFile = join(tmp, "custom-catalog.tsv");
  writeFileSync(catalogFile, rows.join(""));
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = catalogFile;
}

function customRow(id: string, rel: string, meta: string): string {
  return `${id}\t${id}\tcustom\tcustom\tcustom\t${rel}\tlocal/${id}\tgguf\t${meta}\n`;
}

function linkGlmDirectory(): void {
  symlinkSync(join(modelsDir, "GLM-5.3-Flash-AJ-GGUF"), join(modelsDir, "glm-alias"), "dir");
}

function linkGlmFile(): void {
  const aliasDir = join(modelsDir, "aliases");
  mkdirSync(aliasDir, { recursive: true });
  symlinkSync(join(modelsDir, GLM_REL), join(aliasDir, "glm.gguf"), "file");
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

async function expectPlainStartRefusal(target: string): Promise<void> {
  const { result, stderr } = await runStartHermetic(["start", target]);
  expect(stderr).not.toContain("Cannot determine bin path");
  expect(stderr).toBe(`keep-alive start: ${REFUSAL}\n`);
  expect(result).toBe(1);
}

async function expectBinPathFallthrough(target: string): Promise<void> {
  const { result, stderr } = await runStartHermetic(["start", target]);
  expect(result).toBe(1);
  expect(stderr).not.toContain("residency lifecycle refused");
  expect(stderr).not.toContain("ExclusiveGroupOccupied");
  expect(stderr).toContain("Cannot determine bin path for supervisor");
  expect(existsSync(markerPath)).toBe(false);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-keepalive-realpath-"));
  const devStorage = join(tmp, "dev-storage");
  const runtimeDir = join(tmp, "runtime");
  const binDir = join(tmp, "bin");
  // The models root is itself a symlink so every realpath test needs the root
  // resolved too, independent of whether the OS temp dir sits behind one.
  const realModelsDir = join(tmp, "models-store");
  mkdirSync(realModelsDir, { recursive: true });
  modelsDir = join(tmp, "models");
  symlinkSync(realModelsDir, modelsDir, "dir");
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
  modelsDir = "";
});

describe("#517 keep-alive realpath resolution", () => {
  // Kills: a gate that only canonicalizes lexically — the aliased directory
  // has no catalog row, so the occupied-group check never runs.
  test("R1: a directory-symlink spelling refuses before spawn with --json", async () => {
    linkGlmDirectory();
    seedReady("qwen-prod");
    const { result, stdout, stderr } = await runStartHermetic(["start", DIR_ALIAS, "--json"]);

    expect(stderr).not.toContain("Cannot determine bin path");
    expect(stdout.trim()).not.toBe("");
    expect(result).toBe(1);
    expect(JSON.parse(stdout)).toEqual({
      ok: false,
      pid: null,
      error: `keep-alive start: ${REFUSAL}`,
    });
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Kills: realpath handling for directory links only — a file symlink still
  // misses the builtin row and falls through to the spawn path.
  test("R2: a file-symlink spelling refuses before spawn", async () => {
    linkGlmFile();
    seedReady("qwen-prod");
    await expectPlainStartRefusal(FILE_ALIAS);
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Kills: refusing every lexical escape before realpath resolution — this
  // spelling leaves the root lexically but re-enters it through the symlink.
  test("R3: a lexical escape that re-enters through a symlink refuses before spawn", async () => {
    symlinkSync(modelsDir, join(tmp, "models-link"), "dir");
    seedReady("qwen-prod");
    await expectPlainStartRefusal(`../models-link/${GLM_REL}`);
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Kills: runWorker passing the unresolved alias to beforeStart — the gate
  // misses the catalog row and the worker reaches start-failed instead of
  // recording the occupied-group start-refused transition.
  test("R4: the worker gate resolves the aliased spelling and records start-refused", async () => {
    linkGlmDirectory();
    seedReady("qwen-prod");
    const run = await driveWorker(DIR_ALIAS, ["start-refused"]);

    const log = readFileSync(keepAlive.keepAliveLogFile(), "utf8");
    expect(run.exitError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(stateName(run.state)).toBe("start-refused");
    expect(log).toContain(`reason=${REFUSAL}`);
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Kills: resolving the recorded row's group only lexically — the row is
  // keyed by the raw target but its group must come from the real rel on both
  // the failed start and the cleanup stop.
  test("R5: the recorded raw-target row carries the realpath catalog group", async () => {
    linkGlmDirectory();
    seedState("other", "downloaded");
    let duringRow: ResidencyStateRecord | null = null;
    const run = await driveWorker(DIR_ALIAS, ["start-failed"], () => {
      duringRow = readRow(DIR_ALIAS);
    });

    const afterRow = readRow(DIR_ALIAS);
    expect(run.exitError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(stateName(run.state)).toBe("start-failed");
    expect(duringRow).toMatchObject({ model: DIR_ALIAS, state: "failed", group: GROUP });
    expect(afterRow).toMatchObject({ state: "downloaded", group: GROUP });
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Guard: realpath resolution never maps a target outside the models root,
  // even when an escaping catalog row is waiting on that spelling.
  test("G1: a real path escaping the models root stays unmapped", async () => {
    const outside = join(tmp, "elsewhere", "Out-GGUF", "out.gguf");
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, "");
    symlinkSync(outside, join(modelsDir, "out-link.gguf"), "file");
    useCustomCatalog([
      customRow(
        "escape-real",
        "../elsewhere/Out-GGUF/out.gguf",
        '{"residencyGroup":"z13-large-gpu"}',
      ),
    ]);
    seedReady("qwen-prod");
    await expectBinPathFallthrough("out-link.gguf");
  }, 20_000);

  // Guard: a missing realpath target is a miss, not an error or a refusal.
  test("G2: a dangling symlink falls through to the unchanged start path", async () => {
    symlinkSync(join(modelsDir, "missing-target.gguf"), join(modelsDir, "dangling.gguf"), "file");
    seedReady("qwen-prod");
    await expectBinPathFallthrough("dangling.gguf");
  }, 20_000);

  // Guard: lexical catalog matches keep priority over realpath matches; an
  // ungrouped row on the alias spelling must not be bypassed for the builtin
  // row on the real spelling.
  test("G3: a lexical row on the alias spelling wins over the realpath row", async () => {
    linkGlmFile();
    useCustomCatalog([customRow("lexical-alias", FILE_ALIAS, "{}")]);
    seedReady("qwen-prod");
    await expectBinPathFallthrough(FILE_ALIAS);
  }, 20_000);

  // Guard: the recorded start takes its group from the first spelling with a
  // catalog row; a group-less row on the alias spelling must not be bypassed
  // for the grouped builtin row on the real spelling.
  test("G5: a group-less lexical row on the alias spelling keeps the recorded row ungrouped", async () => {
    linkGlmDirectory();
    useCustomCatalog([customRow("glm-alias", DIR_ALIAS, "{}")]);
    seedState("other", "downloaded");
    let duringRow: ResidencyStateRecord | null = null;
    const run = await driveWorker(DIR_ALIAS, ["start-failed"], () => {
      duringRow = readRow(DIR_ALIAS);
    });

    expect(run.exitError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(stateName(run.state)).toBe("start-failed");
    expect(duringRow).toMatchObject({ model: DIR_ALIAS, state: "failed", group: null });
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Guard: the start gate still ignores the caller's own raw-target row after
  // the real rel is resolved.
  test("G4: the caller's own raw-target row is ignored", async () => {
    linkGlmDirectory();
    seedReady(DIR_ALIAS);
    await expectBinPathFallthrough(DIR_ALIAS);
  }, 20_000);
});
