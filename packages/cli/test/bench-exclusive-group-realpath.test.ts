// Part of #517 — RED tests pinning realpath normalization in the pre-spawn
// exclusive-group refusal. At the pinned base the gate is lexical only, so
// symlinks that resolve back to the builtin z13 row miss the catalog row and
// the marker binary runs. Post-fix both the models root and the target file
// are realpathed before catalog lookup; real paths outside the root remain
// unmapped and dangling symlinks fall back to the lexical spelling.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { configSchema } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import { benchLaunchRefusal, runBench } from "../src/commands/bench.js";
import { __resetTestSeams, __setTestSeams, resetGlobals } from "../src/dispatcher.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const GLM_DIR = "GLM-5.3-Flash-AJ-GGUF";
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const DIR_ALIAS = "glm-alias/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const FILE_ALIAS = "aliases/glm.gguf";
const ESCAPE_REENTER = "../outside-link/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;

const OCCUPIED_GLM = `residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by peer-qwen in state ready`;
const SWITCH_GLM = `residency lifecycle refused ${GLM_REL}: profile switch in flight on this node; retry after it settles`;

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
  "LOCAL_AI_BENCH_IMAGE",
  "LOCAL_AI_RECOMMENDATIONS_SOURCE",
  "LOCAL_AI_PRESET_MACBOOK_PRO_48G_BEST_MODEL",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_PRESET_OVERRIDES_FILE",
] as const;

let tmp = "";
let storePath = "";
let benchMarker = "";
let mtmdMarker = "";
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

function writeMarkerBin(binDir: string, name: string, marker: string): void {
  const binPath = join(binDir, name);
  writeFileSync(binPath, `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`);
  chmodSync(binPath, 0o755);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-bench-realpath-"));
  const devStorage = join(tmp, "dev-storage");
  const runtimeDir = join(tmp, "runtime");
  const modelsDir = join(tmp, "models");
  const binDir = join(tmp, "bin");
  storePath = join(tmp, "residency", "operations.sqlite");
  benchMarker = join(tmp, "llama-bench.marker");
  mtmdMarker = join(tmp, "llama-mtmd-cli.marker");
  mkdirSync(devStorage, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const modelPath = join(modelsDir, GLM_REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "");
  writeFileSync(join(dirname(modelPath), "mmproj-GLM-5.3-Flash-AJ.gguf"), "");

  symlinkSync(join(modelsDir, GLM_DIR), join(modelsDir, "glm-alias"));
  mkdirSync(join(modelsDir, "aliases"), { recursive: true });
  symlinkSync(modelPath, join(modelsDir, "aliases", "glm.gguf"));
  // The base vision path looks for the projector beside the alias spelling,
  // so this copy lets R6 reach the marker spawn before the gate is fixed.
  writeFileSync(join(modelsDir, "aliases", "mmproj-GLM-5.3-Flash-AJ.gguf"), "");

  symlinkSync(join(modelsDir, GLM_DIR), join(tmp, "outside-link"));
  const outsideDir = join(tmp, "elsewhere", "Out-GGUF");
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "out.gguf"), "");
  symlinkSync(outsideDir, join(modelsDir, "out-link"));
  symlinkSync(join(tmp, "nope.gguf"), join(modelsDir, "dangling.gguf"));

  writeMarkerBin(binDir, "llama-bench", benchMarker);
  writeMarkerBin(binDir, "llama-mtmd-cli", mtmdMarker);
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
    LLAMA_CPP_HOST: "127.0.0.1",
    LLAMA_CPP_PORT: "65534",
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LOCAL_AI_RECOMMENDATIONS_SOURCE: "off",
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(tmp, "missing-preset-overrides.tsv"),
  });
  for (const key of [
    "LOCAL_AI_SOURCE_MODEL",
    "LOCAL_AI_BENCH_IMAGE",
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

describe("#517 bench exclusive-group realpath targets", () => {
  test("R1: a directory symlink into the occupied model refuses before launch", () => {
    seedReady("peer-qwen");
    expect(benchLaunchRefusal(DIR_ALIAS)).toBe(OCCUPIED_GLM);
  }, 20_000);

  test("R2: a file symlink to the occupied model refuses before launch", () => {
    seedReady("peer-qwen");
    expect(benchLaunchRefusal(FILE_ALIAS)).toBe(OCCUPIED_GLM);
  }, 20_000);

  test("R3: a lexical escape that re-enters through a symlink refuses before launch", () => {
    seedReady("peer-qwen");
    expect(benchLaunchRefusal(ESCAPE_REENTER)).toBe(OCCUPIED_GLM);
  }, 20_000);

  test("R4: a directory symlink sees an in-flight profile switch on the real rel", () => {
    seedSwitchOp();
    expect(benchLaunchRefusal(DIR_ALIAS)).toBe(SWITCH_GLM);
  }, 20_000);

  test("R5: bench preset refuses a directory symlink before spawning llama-bench", async () => {
    seedReady("peer-qwen");
    const { result, stderr } = await captureProcessStreams(() => runBench(["preset", DIR_ALIAS]));
    expect(result).toBe(1);
    expect(stderr).toContain(`bench preset: ${OCCUPIED_GLM}`);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  test("R6: bench vision refuses a file symlink before spawning llama-mtmd-cli", async () => {
    seedReady("peer-qwen");
    const { result, stderr } = await captureProcessStreams(() => runBench(["vision", FILE_ALIAS]));
    expect(result).toBe(1);
    expect(stderr).toContain(`bench vision: ${OCCUPIED_GLM}`);
    expect(existsSync(mtmdMarker)).toBe(false);
  }, 20_000);

  test("G1: a lexical catalog row still decides before the realpath rel", () => {
    seedReady("peer-qwen");
    writeCustomCatalog([["dir-alias-row", DIR_ALIAS]]);
    expect(benchLaunchRefusal(DIR_ALIAS)).toBe(occupiedRefusal(DIR_ALIAS));
  }, 20_000);

  test("G2: a real path that escapes the models root is ignored", () => {
    seedReady("peer-qwen");
    writeCustomCatalog([["escaped-row", "../elsewhere/Out-GGUF/out.gguf"]]);
    expect(benchLaunchRefusal("out-link/out.gguf")).toBeNull();
  }, 20_000);

  test("G3: a dangling symlink does not throw", () => {
    seedReady("peer-qwen");
    expect(benchLaunchRefusal("dangling.gguf")).toBeNull();
  }, 20_000);

  test("G4: a free group still launches through a symlink", () => {
    expect(benchLaunchRefusal(DIR_ALIAS)).toBeNull();
  }, 20_000);
});

// One custom-catalog row per [id, rel] keyed in the occupied group.
function writeCustomCatalog(rows: readonly (readonly [string, string])[]): void {
  const catalogFile = join(tmp, "custom-catalog.tsv");
  writeFileSync(
    catalogFile,
    rows
      .map(
        ([id, rel]) =>
          `${id}\t${id}\tcustom\tcustom\tcustom\t${rel}\tlocal/${id}\tgguf\t{"residencyGroup":"${GROUP}"}\n`,
      )
      .join(""),
  );
  Object.assign(process.env, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
}

function occupiedRefusal(id: string): string {
  return `residency lifecycle refused ${id} downloaded -> loading: ExclusiveGroupOccupied: exclusive group ${GROUP} is held by peer-qwen in state ready`;
}
