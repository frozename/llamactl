// Part of #517 — RED tests pinning relative-spelling normalization in the
// agent-side bench launch refusal. At the pinned base benchLaunchRefusal
// passes the user spelling straight through resolveTarget, so `./`, `//`,
// interior `..`, and root-relative spellings that still resolve inside the
// models root miss the catalog row and spawn the bench binary. Post-fix the
// rel is canonicalized before catalog lookup; spellings that escape the
// models root remain unmapped. The hermetic harness is copied from
// bench-run-exclusive-group-refusal.test.ts: temp dirs, marker binaries, a
// real seeded residency store, and drained subscription streams.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../src/residency/store.js";
import { router } from "../../src/router.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "../../src/safe-fs.js";

// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;

const OCCUPIED_REFUSAL = `residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by peer-qwen in state ready`;

const originalEnv = { ...process.env };
let root = "";
let storePath = "";
let benchMarker = "";
let mtmdMarker = "";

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

// benchPresetRun/benchVisionRun are subscriptions: drain the stream and keep
// the terminal rejection — the refusal post-fix, the bench error at base —
// as the assertion target. Progress events carry no assertion weight.
async function drain<T>(stream: AsyncIterable<T>): Promise<{
  error: Error | null;
  events: T[];
}> {
  const events: T[] = [];
  try {
    for await (const event of stream) {
      events.push(event);
    }
    return { error: null, events };
  } catch (err) {
    return { error: err instanceof Error ? err : new Error(String(err)), events };
  }
}

function findDone<E extends { type: string }, T extends string>(
  events: readonly E[],
  type: T,
): Extract<E, { type: T }> | undefined {
  return events.find((e): e is Extract<E, { type: T }> => e.type === type);
}

function presetRun(
  target: string,
): ReturnType<ReturnType<typeof router.createCaller>["benchPresetRun"]> {
  return router.createCaller({}).benchPresetRun({ target });
}

function visionRun(
  target: string,
): ReturnType<ReturnType<typeof router.createCaller>["benchVisionRun"]> {
  return router.createCaller({}).benchVisionRun({ target });
}

function autotunePull(
  rel: string,
  wasMissing: boolean,
): ReturnType<ReturnType<typeof router.createCaller>["autotuneAfterPull"]> {
  return router.createCaller({}).autotuneAfterPull({ rel, wasMissing });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-bench-run-group-"));
  const modelsDir = join(root, "models");
  const runtimeDir = join(root, "runtime");
  const binDir = join(root, "bin");
  storePath = join(root, "residency", "operations.sqlite");
  benchMarker = join(root, "llama-bench.marker");
  mtmdMarker = join(root, "llama-mtmd-cli.marker");
  mkdirSync(modelsDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const modelPath = join(modelsDir, GLM_REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "");
  // The mmproj sibling lets benchVision reach the spawn at base.
  writeFileSync(join(dirname(modelPath), "mmproj-GLM-5.3-Flash-AJ.gguf"), "");
  writeMarkerBin(binDir, "llama-bench", benchMarker);
  writeMarkerBin(binDir, "llama-mtmd-cli", mtmdMarker);
  Object.assign(process.env, {
    DEV_STORAGE: join(root, "dev"),
    LLAMACTL_RESIDENCY_STORE: storePath,
    LLAMACTL_WORKLOADS_DIR: join(root, "workloads"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMA_CPP_MODELS: modelsDir,
    LLAMA_CPP_BIN: binDir,
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LLAMACTL_CONFIG: join(root, "config-missing"),
    LLAMACTL_NODE_NAME: "local",
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(root, "missing-custom-catalog.tsv"),
    LOCAL_AI_RECOMMENDATIONS_SOURCE: "off",
  });
  for (const key of [
    "LOCAL_AI_SOURCE_MODEL",
    "LOCAL_AI_BENCH_IMAGE",
    "LLAMA_CPP_AUTO_TUNE_ON_PULL",
    "LLAMA_CPP_AUTO_BENCH_VISION",
  ]) {
    Reflect.deleteProperty(process.env, key);
  }
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("#517 bench run exclusive-group normalized relative targets", () => {
  // Kills: no canonicalization in benchPresetRun — at base `./` misses the
  // catalog row, llama-bench spawns, and the stream rejects with the bench
  // failure instead of the residency refusal.
  test("N1: benchPresetRun refuses a leading-dot relative spelling before spawning llama-bench", async () => {
    seedReady("peer-qwen");
    const { error } = await drain(await presetRun(`./${GLM_REL}`));
    expect(error?.message ?? "").toContain(OCCUPIED_REFUSAL);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: no canonicalization in benchVisionRun — at base the repeated
  // separator misses the catalog row and llama-mtmd-cli spawns.
  test("N2: benchVisionRun refuses a repeated-separator spelling before spawning llama-mtmd-cli", async () => {
    seedReady("peer-qwen");
    const { error } = await drain(await visionRun(GLM_REL.replace("/", "//")));
    expect(error?.message ?? "").toContain(OCCUPIED_REFUSAL);
    expect(existsSync(mtmdMarker)).toBe(false);
  }, 20_000);

  // Kills: lexical normalization that handles `./` but not interior `..`.
  test("N3: benchPresetRun refuses an interior dot-dot spelling before spawning llama-bench", async () => {
    seedReady("peer-qwen");
    const { error } = await drain(
      await presetRun(
        "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/../AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf",
      ),
    );
    expect(error?.message ?? "").toContain(OCCUPIED_REFUSAL);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: normalization anchored at the process cwd instead of the models
  // root. The models dir basename is `models`, so this spelling resolves
  // back inside it.
  test("N4: benchPresetRun refuses a root-relative spelling that stays inside models", async () => {
    seedReady("peer-qwen");
    const { error } = await drain(await presetRun(`../models/${GLM_REL}`));
    expect(error?.message ?? "").toContain(OCCUPIED_REFUSAL);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: canonicalizing for catalog lookup but failing to pass the
  // canonical rel into the profile-switch refusal id.
  test("N5: an in-flight profile switch refuses a leading-dot relative spelling", async () => {
    seedSwitchOp();
    const { error } = await drain(await presetRun(`./${GLM_REL}`));
    expect(error?.message ?? "").toContain(
      `residency lifecycle refused ${GLM_REL}: profile switch in flight on this node; retry after it settles`,
    );
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: canonicalizing only the two direct bench procedures. At base the
  // autotune launchRefusal receives the leading-dot spelling, misses the
  // catalog row, and the marker spawns.
  test("N6: autotuneAfterPull refuses a leading-dot relative spelling before spawning llama-bench", async () => {
    seedReady("peer-qwen");
    const { events } = await drain(await autotunePull(`./${GLM_REL}`, true));
    const done = findDone(events, "done-tune");
    expect(done?.result.preset).toEqual({
      ran: false,
      reason: { kind: "exclusive-group-occupied", message: OCCUPIED_REFUSAL },
    });
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  test("G1: a dot-dot spelling that escapes the models root remains unmapped", async () => {
    const escapedPath = join(root, "elsewhere", GLM_REL);
    mkdirSync(dirname(escapedPath), { recursive: true });
    writeFileSync(escapedPath, "");
    seedReady("peer-qwen");
    const { error } = await drain(await presetRun(`../elsewhere/${GLM_REL}`));
    expect(error?.message ?? "").not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(benchMarker)).toBe(true);
  }, 20_000);

  test("G2: a leading-dot uncatalogued spelling still launches llama-bench", async () => {
    const uncataloguedRel = "Uncatalogued-GGUF/uncatalogued-Q4_K_M.gguf";
    const uncataloguedPath = join(root, "models", uncataloguedRel);
    mkdirSync(dirname(uncataloguedPath), { recursive: true });
    writeFileSync(uncataloguedPath, "");
    seedReady("peer-qwen");
    const { error } = await drain(await presetRun(`./${uncataloguedRel}`));
    expect(error?.message ?? "").not.toContain("residency lifecycle refused");
    expect(existsSync(benchMarker)).toBe(true);
  }, 20_000);

  test("G3: the canonical rel still refuses the occupied group", async () => {
    seedReady("peer-qwen");
    const { error } = await drain(await presetRun(GLM_REL));
    expect(error?.message ?? "").toContain(OCCUPIED_REFUSAL);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);
});

// One custom-catalog row per [id, rel] keyed in the occupied group.
function writeCustomCatalog(rows: readonly (readonly [string, string])[]): void {
  const catalogFile = join(root, "custom-catalog.tsv");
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
const ESCAPE_REL = "../elsewhere/Uncatalogued-GGUF/uncatalogued-Q4_K_M.gguf";

// Ported from the CLI suite (bench-exclusive-group-normalized-rel.test.ts) so
// the agent-side candidate loop in benchLaunchRefusal pins the same behaviour.
describe("#517 agent benchLaunchRefusal raw-spelling fallback and escape guard", () => {
  // Kills: dropping the raw fallback (candidates = [gateRel] only). The row
  // is keyed on the non-canonical spelling, so only the raw candidate hits.
  test("F1: a custom row keyed on a non-canonical spelling is refused under the raw id", async () => {
    seedReady("peer-qwen");
    writeCustomCatalog([["raw-only", RAW_REL]]);
    const { error } = await drain(await presetRun(RAW_REL));
    expect(error?.message ?? "").toContain(occupiedRefusal(RAW_REL));
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: reversing the candidate order. With rows for both spellings the
  // canonical row wins, so the refusal names the canonical rel.
  test("F2: the canonical candidate is tried before the raw spelling", async () => {
    seedReady("peer-qwen");
    writeCustomCatalog([
      ["raw-first", RAW_REL],
      ["canon-second", RAW_CANON],
    ]);
    const { error } = await drain(await presetRun(RAW_REL));
    expect(error?.message ?? "").toContain(occupiedRefusal(RAW_CANON));
    expect(error?.message ?? "").not.toContain(occupiedRefusal(RAW_REL));
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Positive control for F4: the escaping row is valid and matches its own
  // raw spelling, so F4's missing refusal is not a dead row.
  test("F3: a custom row keyed on an escaping spelling matches that exact spelling", async () => {
    seedReady("peer-qwen");
    writeCustomCatalog([["escape-row", ESCAPE_REL]]);
    const { error } = await drain(await presetRun(ESCAPE_REL));
    expect(error?.message ?? "").toContain(occupiedRefusal(ESCAPE_REL));
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: dropping the escape guard. `../models/../elsewhere/<rel>` would
  // canonicalize to the escaping `../elsewhere/<rel>` and match that row;
  // with the guard the raw spelling is kept and no row names it.
  test("F4: an escaping spelling is not matched through its canonical form", async () => {
    seedReady("peer-qwen");
    writeCustomCatalog([["escape-row", ESCAPE_REL]]);
    const { error } = await drain(
      await presetRun("../models/../elsewhere/Uncatalogued-GGUF/uncatalogued-Q4_K_M.gguf"),
    );
    expect(error?.message ?? "").not.toContain("residency lifecycle refused");
  }, 20_000);

  // Kills: dropping the bare `..` check from the escape guard. The spelling
  // `../models/..` canonicalizes to `..` (the models root's parent), which
  // does not start with `../`; the guard keeps the raw spelling, so a row
  // keyed on `..` is not matched.
  test("F5: a row keyed on a bare dot-dot is not matched through the root's parent", async () => {
    seedReady("peer-qwen");
    writeCustomCatalog([["parent-row", ".."]]);
    const { error } = await drain(await presetRun("../models/.."));
    expect(error?.message ?? "").not.toContain("residency lifecycle refused");
  }, 20_000);
});
