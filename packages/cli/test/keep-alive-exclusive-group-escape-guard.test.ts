// Part of #517 — pins the keepAliveGateRel models-root escape guard.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { keepAlive } from "@llamactl/core";
import { configSchema } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;

// Custom-catalog rows keyed on the CANONICAL escaping spellings of the two
// targets below. The gate must never look them up, so they stay unmapped.
const ESCAPE_ROW =
  'escape-raw\tescape-raw\tcustom\tcustom\tcustom\t../escape/raw.gguf\tlocal/escape-raw\tgguf\t{"residencyGroup":"z13-large-gpu"}\n';
const DOTDOT_ROW =
  'dotdot\tdotdot\tcustom\tcustom\tcustom\t..\tlocal/dotdot\tgguf\t{"residencyGroup":"z13-large-gpu"}\n';

// `sub/../../escape/raw.gguf` canonicalizes to `../escape/raw.gguf`;
// `sub/../..` canonicalizes to the bare `..`. Both name nothing under the
// models root, so neither is ever a catalog rel.
const ESCAPE_TARGET = "sub/../../escape/raw.gguf";
const DOTDOT_TARGET = "sub/../..";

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

// Points the catalog at a custom TSV holding `rows`, so an escaping target has
// a row waiting for it on its canonical spelling.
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

// The unchanged fall-through: the gate stays silent and `start` stops at the
// truncated argv instead of spawning a supervisor.
async function expectEscapeFallsThrough(target: string): Promise<void> {
  const { result, stderr } = await runStartHermetic(["start", target]);
  expect(result).toBe(1);
  expect(stderr).not.toContain("residency lifecycle refused");
  expect(stderr).not.toContain("ExclusiveGroupOccupied");
  expect(stderr).toContain("Cannot determine bin path for supervisor");
  expect(existsSync(markerPath)).toBe(false);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-keepalive-escape-guard-"));
  const devStorage = join(tmp, "dev-storage");
  const runtimeDir = join(tmp, "runtime");
  const modelsDir = join(tmp, "models");
  const binDir = join(tmp, "bin");
  storePath = join(tmp, "residency", "operations.sqlite");
  markerPath = join(tmp, "marker");
  mkdirSync(devStorage, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(modelsDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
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

describe("#517 keepAliveGateRel models-root escape guard", () => {
  // Kills: deleting the escape branch wholesale — the `../` spelling would
  // canonicalize onto the custom row and refuse instead of falling through.
  test("E1: a `../` escaping start target stays unmapped and launches as before", async () => {
    seedReady("qwen-prod");
    useCustomCatalog([ESCAPE_ROW]);
    await expectEscapeFallsThrough(ESCAPE_TARGET);
  }, 20_000);

  // Kills: an escape check that only tests the `../` prefix — a target
  // canonicalizing to the bare `..` would match the bare-`..` row and refuse.
  test("E2: a bare-`..` escaping start target stays unmapped and launches as before", async () => {
    seedReady("qwen-prod");
    useCustomCatalog([DOTDOT_ROW]);
    await expectEscapeFallsThrough(DOTDOT_TARGET);
  }, 20_000);

  // Kills: the same deleted escape branch seen through the worker's
  // `beforeStart` gate — the worker would record start-refused for a target
  // that is no catalog rel at all.
  test("E3: the worker gate stays silent for an escaping target", async () => {
    seedReady("qwen-prod");
    useCustomCatalog([ESCAPE_ROW]);
    const run = await driveWorker(ESCAPE_TARGET, ["start-failed", "start-refused"]);

    const log = readFileSync(keepAlive.keepAliveLogFile(), "utf8");
    expect(run.exitError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(stateName(run.state)).toBe("start-failed");
    expect(stateName(run.state)).not.toBe("start-refused");
    expect(log).not.toContain("start-refused rel=");
    expect(log).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);

  // Kills: the same deleted escape branch seen through the recorded row —
  // keepAliveRecordedStart would resolve the escaping canonical spelling and
  // group its raw-target row on `z13-large-gpu`. Base records the raw-target
  // row with `residency_group` NULL, so the group assertion is base's own
  // behaviour, not an aspiration.
  test("E4: an escaping target's recorded row stays ungrouped", async () => {
    seedState("other", "downloaded");
    useCustomCatalog([ESCAPE_ROW]);
    let duringRow: ResidencyStateRecord | null = null;
    const run = await driveWorker(ESCAPE_TARGET, ["start-failed"], () => {
      duringRow = readRow(ESCAPE_TARGET);
    });

    const afterRow = readRow(ESCAPE_TARGET);
    expect(run.exitError).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(stateName(run.state)).toBe("start-failed");
    expect(duringRow).toMatchObject({ model: ESCAPE_TARGET, state: "failed", group: null });
    expect(afterRow?.group).toBeNull();
    expect(existsSync(markerPath)).toBe(false);
  }, 20_000);
});
