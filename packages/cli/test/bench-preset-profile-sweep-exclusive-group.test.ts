// Part of #517 — RED tests pinning the per-profile exclusive-group gate in
// the local `llamactl bench preset` sweep. At the pinned base the CLI checks
// the residency store once before calling benchPreset, so this test starts
// with no store file and lets the first fake llama-bench spawn move a seeded
// store into place: the remaining two profiles still spawn and the tuned row
// is saved. Post-fix the CLI threads the gate into benchPreset, which
// re-checks it before every profile spawn and aborts the sweep with the
// refusal after the first marker line. Everything is hermetic: temp dirs, an
// executable shell fake, a real seeded SQLite store moved into place by that
// fake, in-process local dispatch, and captured process streams.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { configSchema } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import { runBench } from "../src/commands/bench.js";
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
let runtimeDir = "";
let storePath = "";
let sideStorePath = "";
let benchMarker = "";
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

function seedReady(model: string): void {
  const store = openResidencyOperationStore({ path: sideStorePath });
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

function writeMovingStoreBenchBin(binDir: string): void {
  const binPath = join(binDir, "llama-bench");
  writeFileSync(
    binPath,
    [
      "#!/bin/sh",
      `echo ran >> "${benchMarker}"`,
      `if [ -f "${sideStorePath}" ]; then`,
      `  mv "${sideStorePath}" "${storePath}"`,
      `  if [ -f "${sideStorePath}-wal" ]; then mv "${sideStorePath}-wal" "${storePath}-wal"; fi`,
      `  if [ -f "${sideStorePath}-shm" ]; then mv "${sideStorePath}-shm" "${storePath}-shm"; fi`,
      "fi",
      `echo '{"n_gen":64,"n_prompt":0,"avg_ts":25.0}'`,
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(binPath, 0o755);
}

function markerLines(): string[] {
  if (!existsSync(benchMarker)) return [];
  return readFileSync(benchMarker, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0);
}

function benchProfilesBody(): string {
  const file = join(runtimeDir, "llama-bench-profiles.tsv");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-bench-sweep-group-"));
  const devStorage = join(tmp, "dev-storage");
  runtimeDir = join(tmp, "runtime");
  const modelsDir = join(tmp, "models");
  const binDir = join(tmp, "bin");
  storePath = join(tmp, "residency", "operations.sqlite");
  sideStorePath = join(tmp, "side", "operations.sqlite");
  benchMarker = join(tmp, "llama-bench.marker");
  mkdirSync(devStorage, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(dirname(storePath), { recursive: true });
  const modelPath = join(modelsDir, GLM_REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "");
  const uncataloguedPath = join(modelsDir, UNCATALOGUED_REL);
  mkdirSync(dirname(uncataloguedPath), { recursive: true });
  writeFileSync(uncataloguedPath, "");
  writeMovingStoreBenchBin(binDir);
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
  runtimeDir = "";
});

describe("#517 bench preset profile-sweep exclusive-group refusal", () => {
  // Kills: a CLI-only preflight gate, or benchPreset consulting its gate only
  // once before the sweep — the store appears during the first successful
  // profile, so the second spawn is the first one that must be refused.
  test("C1: a group occupied after the first profile aborts the sweep before the second spawn", async () => {
    seedReady("peer-qwen");
    const { result, stdout, stderr } = await captureProcessStreams(() =>
      runBench(["preset", GLM_REL, "text"]),
    );
    expect(result).toBe(1);
    expect(markerLines()).toHaveLength(1);
    expect(stderr).toContain(OCCUPIED_REFUSAL);
    expect(stdout).not.toContain("Saved tuned launch profile");
    expect(benchProfilesBody()).not.toContain(GLM_REL);
  }, 20_000);

  test("G2: an uncatalogued rel has no group and still sweeps all three profiles", async () => {
    seedReady("peer-qwen");
    const { result, stderr } = await captureProcessStreams(() =>
      runBench(["preset", UNCATALOGUED_REL, "text"]),
    );
    expect(result).toBe(0);
    expect(markerLines()).toHaveLength(3);
    expect(stderr).not.toContain("residency lifecycle refused");
  }, 20_000);
});
