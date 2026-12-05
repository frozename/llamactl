// Part of #517 — RED tests pinning realpath resolution in the keep-alive
// exclusive-group gate and recorded row group.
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

// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const DIR_TARGET = "glm-alias/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const REFUSAL = `residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready`;
const START_REFUSAL = `keep-alive start: ${REFUSAL}`;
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

// Points the catalog at a custom TSV holding `rows`, so a lexical spelling can
// have a row waiting for it independently of the realpath it resolves to.
function useCustomCatalog(rows: readonly string[]): void {
  const catalogFile = join(tmp, "custom-catalog.tsv");
  writeFileSync(catalogFile, rows.join(""));
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = catalogFile;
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

function linkDirectoryAlias(): void {
  symlinkSync(join(modelsDir, "GLM-5.3-Flash-AJ-GGUF"), join(modelsDir, "glm-alias"));
}

async function expectStartRefusal(target: string): Promise<void> {
  seedReady("qwen-prod");
  const { result, stderr } = await runStartHermetic(["start", target]);
  expect(result).toBe(1);
  expect(stderr).toContain(`${START_REFUSAL}\n`);
  expect(stderr).not.toContain("Cannot determine bin path");
  expect(existsSync(markerPath)).toBe(false);
}

async function expectFallsThrough(target: string): Promise<void> {
  seedReady("qwen-prod");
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
  modelsDir = join(tmp, "models");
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
  modelsDir = "";
});

describe("#517 keep-alive realpath resolution", () => {
  // Kills: the launch gate matching only the lexical spelling — a directory
  // symlink to the occupied catalog rel misses the row and the gate is skipped.
  test("R1: a directory symlink spelling of the occupied rel refuses before any spawn", async () => {
    linkDirectoryAlias();
    await expectStartRefusal(DIR_TARGET);
  }, 20_000);

  // Kills: realpath handling that resolves directory components but not a
  // final file symlink — this spelling still names the same artifact bytes.
  test("R2: a file symlink spelling of the occupied rel refuses before any spawn", async () => {
    mkdirSync(join(modelsDir, "aliases"), { recursive: true });
    symlinkSync(join(modelsDir, GLM_REL), join(modelsDir, "aliases", "glm.gguf"));
    await expectStartRefusal("aliases/glm.gguf");
  }, 20_000);

  // Kills: an escape guard applied before realpath — lexically this target
  // leaves the models root, but its realpath re-enters it through the symlink.
  test("R3: a lexical escape that re-enters through a symlink refuses with the real rel", async () => {
    symlinkSync(modelsDir, join(tmp, "models-link"));
    await expectStartRefusal(`../models-link/${GLM_REL}`);
  }, 20_000);

  // Kills: the realpath gate missing --json, or a --json refusal shaped
  // differently from the agent's `{ ok, pid, error }` reply.
  test("R4: a directory-symlink --json refusal prints exactly the refusal payload on stdout", async () => {
    linkDirectoryAlias();
    seedReady("qwen-prod");
    const { result, stdout, stderr } = await runStartHermetic(["start", DIR_TARGET, "--json"]);
    expect(result).toBe(1);
    expect(stderr).toBe("");
    expect(stdout).toBe(
      `${JSON.stringify({ ok: false, pid: null, error: START_REFUSAL }, null, 2)}\n`,
    );
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Kills: runWorker passing the unresolved spelling to beforeStart — the
  // gate misses the catalog row and the worker reaches start-failed instead
  // of recording the occupied-group start-refused transition.
  test("W1: the worker gate realpaths the spelling and records start-refused", async () => {
    linkDirectoryAlias();
    seedReady("qwen-prod");
    const run = await driveWorker(DIR_TARGET, ["start-failed", "start-refused"]);

    const log = readFileSync(keepAlive.keepAliveLogFile(), "utf8");
    expect(run.exitError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(stateName(run.state)).toBe("start-refused");
    expect(log).toContain("start-refused rel=");
    expect(log).toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Kills: resolving the recorded row's group from the unresolved worker
  // rel — the row is keyed by the raw target but grouped by the real catalog
  // rel on both the failed start and the cleanup stop.
  test("W2: the recorded raw-target row carries the realpath catalog group", async () => {
    linkDirectoryAlias();
    seedState("other", "downloaded");
    let duringRow: ResidencyStateRecord | null = null;
    const run = await driveWorker(DIR_TARGET, ["start-failed"], () => {
      duringRow = readRow(DIR_TARGET);
    });

    const afterRow = readRow(DIR_TARGET);
    expect(run.exitError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(stateName(run.state)).toBe("start-failed");
    expect(duringRow).toMatchObject({ model: DIR_TARGET, state: "failed", group: GROUP });
    expect(afterRow).toMatchObject({ model: DIR_TARGET, state: "downloaded", group: GROUP });
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Guard: a lexical row still decides first. Realpath resolution must not
  // bypass the exact-spelling custom row, even when that row has no group.
  test("G1: a lexical catalog row on the symlink spelling still decides first", async () => {
    linkDirectoryAlias();
    useCustomCatalog([
      `glm-alias\tglm-alias\tcustom\tcustom\tcustom\t${DIR_TARGET}\tlocal/glm-alias\tgguf\t{}\n`,
    ]);
    await expectFallsThrough(DIR_TARGET);
  }, 20_000);

  // Guard: a realpath escaping the models root is ignored rather than
  // canonicalized onto the escaping custom row.
  test("G2: a real path escaping the models root stays unmapped", async () => {
    const elsewhere = join(tmp, "elsewhere");
    mkdirSync(join(elsewhere, "Out-GGUF"), { recursive: true });
    writeFileSync(join(elsewhere, "Out-GGUF", "out.gguf"), "");
    symlinkSync(elsewhere, join(modelsDir, "outside"));
    useCustomCatalog([
      'outside\toutside\tcustom\tcustom\tcustom\t../elsewhere/Out-GGUF/out.gguf\tlocal/outside\tgguf\t{"residencyGroup":"z13-large-gpu"}\n',
    ]);
    await expectFallsThrough("outside/Out-GGUF/out.gguf");
  }, 20_000);

  // Guard: realpath failure is not fatal; a dangling symlink simply has no
  // resolved catalog row and keeps the unchanged start failure.
  test("G3: a dangling symlink falls through without throwing", async () => {
    symlinkSync(join(tmp, "missing"), join(modelsDir, "dangling"));
    await expectFallsThrough("dangling/x.gguf");
  }, 20_000);
});
