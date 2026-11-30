// Part of #517 — RED tests pinning relative-spelling normalization in the
// pre-spawn exclusive-group refusal. At the pinned base benchLaunchRefusal
// passes the user spelling straight through resolveTarget, so `./`, `//`,
// interior `..`, and root-relative spellings that still resolve inside the
// models root miss the catalog row and spawn the bench binary. Post-fix the
// rel is canonicalized before catalog lookup; spellings that escape the
// models root remain unmapped. The hermetic harness is copied from
// bench-exclusive-group.test.ts: temp dirs, marker binaries, a real seeded
// residency store, in-process local dispatch, and captured process streams.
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
  writeFileSync,
} from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const UNCATALOGUED_REL = "Uncatalogued-GGUF/uncatalogued-Q4_K_M.gguf";
const NOW = 1_000_000_000;

const OCCUPIED_REFUSAL = `residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by peer-qwen in state ready`;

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
  tmp = mkdtempSync(join(tmpdir(), "llamactl-bench-group-"));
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
  // The mmproj sibling lets `bench vision` reach the spawn at base; the
  // uncatalogued rel is a literal passthrough with no catalog row.
  writeFileSync(join(dirname(modelPath), "mmproj-GLM-5.3-Flash-AJ.gguf"), "");
  const uncataloguedPath = join(modelsDir, UNCATALOGUED_REL);
  mkdirSync(dirname(uncataloguedPath), { recursive: true });
  writeFileSync(uncataloguedPath, "");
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

describe("#517 bench exclusive-group normalized relative targets", () => {
  test("N1: bench preset refuses a leading-dot relative spelling before spawning llama-bench", async () => {
    seedReady("peer-qwen");
    const { result, stderr } = await captureProcessStreams(() =>
      runBench(["preset", `./${GLM_REL}`]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(`bench preset: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  test("N2: bench vision refuses a repeated-separator spelling before spawning llama-mtmd-cli", async () => {
    seedReady("peer-qwen");
    const { result, stderr } = await captureProcessStreams(() =>
      runBench(["vision", GLM_REL.replace("/", "//")]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(`bench vision: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(mtmdMarker)).toBe(false);
  }, 20_000);

  test("N3: bench preset refuses an interior dot-dot spelling before spawning llama-bench", async () => {
    seedReady("peer-qwen");
    const { result, stderr } = await captureProcessStreams(() =>
      runBench([
        "preset",
        "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/../AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf",
      ]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(`bench preset: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  test("N4: bench preset refuses a root-relative spelling that stays inside models", async () => {
    seedReady("peer-qwen");
    const { result, stderr } = await captureProcessStreams(() =>
      runBench(["preset", `../models/${GLM_REL}`]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(`bench preset: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  test("N5: an in-flight profile switch refuses a leading-dot relative spelling", async () => {
    seedSwitchOp();
    const { result, stderr } = await captureProcessStreams(() =>
      runBench(["preset", `./${GLM_REL}`]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `bench preset: residency lifecycle refused ${GLM_REL}: profile switch in flight on this node; retry after it settles`,
    );
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  test("N6: benchLaunchRefusal canonicalizes a leading-dot relative spelling", () => {
    seedReady("peer-qwen");
    expect(benchLaunchRefusal(`./${GLM_REL}`)).toBe(OCCUPIED_REFUSAL);
  }, 20_000);

  test("G1: a dot-dot spelling that escapes the models root remains unmapped", async () => {
    seedReady("peer-qwen");
    const { result, stderr } = await captureProcessStreams(() =>
      runBench(["preset", `../elsewhere/${GLM_REL}`]),
    );
    expect(result).toBe(1);
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(stderr).toContain("Model file not found");
  }, 20_000);

  test("G2: a leading-dot uncatalogued spelling still launches llama-bench", async () => {
    seedReady("peer-qwen");
    const { stderr } = await captureProcessStreams(() =>
      runBench(["preset", `./${UNCATALOGUED_REL}`]),
    );
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(existsSync(benchMarker)).toBe(true);
  }, 20_000);

  test("G3: the canonical rel still refuses the occupied group", async () => {
    seedReady("peer-qwen");
    const { result, stderr } = await captureProcessStreams(() => runBench(["preset", GLM_REL]));
    expect(result).toBe(1);
    expect(stderr).toContain(`bench preset: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(benchMarker)).toBe(false);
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

const RAW_REL = "./Raw-GGUF/raw-Q4_K_M.gguf";
const RAW_CANON = "Raw-GGUF/raw-Q4_K_M.gguf";
const ESCAPE_REL = `../elsewhere/${UNCATALOGUED_REL}`;

describe("#517 benchLaunchRefusal raw-spelling fallback and escape guard", () => {
  // Kills: dropping the raw fallback (candidates = [gateRel] only). The row
  // is keyed on the non-canonical spelling, so only the raw candidate hits.
  test("F1: a custom row keyed on a non-canonical spelling is refused under the raw id", () => {
    seedReady("peer-qwen");
    writeCustomCatalog([["raw-only", RAW_REL]]);
    expect(benchLaunchRefusal(RAW_REL)).toBe(occupiedRefusal(RAW_REL));
  }, 20_000);

  // Kills: reversing the candidate order. With rows for both spellings the
  // canonical row wins, so the refusal names the canonical rel.
  test("F2: the canonical candidate is tried before the raw spelling", () => {
    seedReady("peer-qwen");
    writeCustomCatalog([
      ["raw-first", RAW_REL],
      ["canon-second", RAW_CANON],
    ]);
    expect(benchLaunchRefusal(RAW_REL)).toBe(occupiedRefusal(RAW_CANON));
  }, 20_000);

  // Positive control for F4: the escaping row is valid and matches its own
  // raw spelling, so F4's null is not a dead row.
  test("F3: a custom row keyed on an escaping spelling matches that exact spelling", () => {
    seedReady("peer-qwen");
    writeCustomCatalog([["escape-row", ESCAPE_REL]]);
    expect(benchLaunchRefusal(ESCAPE_REL)).toBe(occupiedRefusal(ESCAPE_REL));
  }, 20_000);

  // Kills: dropping the escape guard. `../models/../elsewhere/<rel>` would
  // canonicalize to the escaping `../elsewhere/<rel>` and match that row;
  // with the guard the raw spelling is kept and no row names it.
  test("F4: an escaping spelling is not matched through its canonical form", () => {
    seedReady("peer-qwen");
    writeCustomCatalog([["escape-row", ESCAPE_REL]]);
    expect(benchLaunchRefusal(`../models/../elsewhere/${UNCATALOGUED_REL}`)).toBeNull();
  }, 20_000);
});
