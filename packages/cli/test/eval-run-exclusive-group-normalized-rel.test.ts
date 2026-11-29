// Part of #517 — RED tests pinning canonical-rel normalization before the
// pre-spawn exclusive-group refusal in `llamactl eval run`. At the pinned
// base evalSandboxLaunchGroup calls catalog.findByRel on the raw spelling,
// so ./, doubled slashes, and in-root dot-dots all miss the catalog row and
// no gate fires; the marker llama-server runs and exits 1, waitForHealth
// throws "server died during startup", and runEval rejects — the .catch
// wrapper turns that throw into an assertion failure on `result`. Post-fix
// the guard resolves the spelling under the models root, uses the canonical
// catalog rel in the refusal, and fires before ensureEvalRoot: exit 1, the
// refusal line on stderr, no marker, no $DEV_STORAGE/eval. Everything is
// hermetic: temp dirs, a /bin/sh marker binary, a real seeded residency
// store, and a loopback port probe so the base path can never send traffic
// to a live server on 18181.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import { runEval } from "../src/commands/eval.js";
import { resetGlobals } from "../src/dispatcher.js";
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
const EVAL_PORT = 18181;

const ENV_KEYS = [
  "DEV_STORAGE",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_BIN",
  "LLAMACTL_RESIDENCY_STORE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
] as const;

let tmp = "";
let devStorage = "";
let modelsDir = "";
let binDir = "";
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

// spawnServer hard-codes port 18181; if a live server already accepts there
// the base path would send eval traffic to it, so refuse to run at all.
async function assertEvalPortFree(): Promise<void> {
  const busy = await new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: EVAL_PORT });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
  if (busy) {
    throw new Error("port 18181 busy; refusing to run eval RED case");
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-eval-exclusive-normalized-"));
  devStorage = join(tmp, "dev-storage");
  modelsDir = join(tmp, "models");
  binDir = join(tmp, "bin");
  storePath = join(tmp, "residency", "operations.sqlite");
  markerPath = join(tmp, "marker");
  mkdirSync(devStorage, { recursive: true });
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
    LLAMA_CPP_MODELS: modelsDir,
    LLAMA_CPP_BIN: binDir,
    LLAMACTL_RESIDENCY_STORE: storePath,
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "missing-custom-catalog.tsv"),
  });
  resetGlobals();
});

afterEach(() => {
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

describe("#517 eval run normalized-rel exclusive-group refusal", () => {
  // Kills: findByRel on the raw arg — the leading ./ never reaches the
  // catalog row — or the refusal id still being the raw spelling rather
  // than the canonical rel.
  test("N1: a leading ./ spelling is refused under the canonical rel", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", `./${GLM_REL}`]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready\n`,
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: findByRel on the raw arg — the doubled slash never reaches the
  // catalog row — or the refusal id still being the raw spelling rather
  // than the canonical rel.
  test("N2: a doubled-slash spelling is refused under the canonical rel", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    const spelling =
      "GLM-5.3-Flash-AJ-GGUF//AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", spelling]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready\n`,
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: findByRel on the raw arg — the inner dot-dot never reaches the
  // catalog row — or the refusal id still being the raw spelling rather
  // than the canonical rel.
  test("N3: an inner dot-dot spelling is refused under the canonical rel", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    const spelling =
      "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/../AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", spelling]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready\n`,
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: normalising without resolving against the models root — the
  // leading ../models must resolve back under LLAMA_CPP_MODELS before the
  // catalog lookup — or the refusal id still being the raw spelling rather
  // than the canonical rel.
  test("N4: a dot-dot that re-enters the models root is refused under the canonical rel", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", `../models/${GLM_REL}`]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready\n`,
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: findByRel on the raw arg in the profile-switch branch — without
  // the canonical catalog row the nonterminal operation is never inspected —
  // or the refusal id still being the raw spelling rather than the canonical
  // rel.
  test("N5: a leading ./ spelling is refused while a profile switch is in flight", async () => {
    await assertEvalPortFree();
    seedSwitchOp();
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", `./${GLM_REL}`]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${GLM_REL}: profile switch in flight on this node; retry after it settles`,
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);
});

describe("#517 eval run normalized-rel fallbacks keep the raw lookup", () => {
  // Kills: dropping the `if (!models) return model;` branch — with the
  // variable unset the spelling would resolve against the cwd, normalise to
  // the canonical rel, and fire the gate. The pre-fix raw lookup misses the
  // catalog row, so the gate stays unfired and the run proceeds to
  // ensureEvalRoot and then modelPathForRel's "LLAMA_CPP_MODELS is not set".
  test("F1: LLAMA_CPP_MODELS unset leaves a ./ spelling ungated (raw lookup)", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    Reflect.deleteProperty(process.env, "LLAMA_CPP_MODELS");
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", `./${GLM_REL}`]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe("threw: Error: LLAMA_CPP_MODELS is not set");
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(true);
  }, 20_000);

  // Pins the unset-variable raw lookup still matching a canonical rel, as
  // at the base: the gate fires under the raw id before ensureEvalRoot.
  test("F2: LLAMA_CPP_MODELS unset still refuses the canonical rel under the raw id", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    Reflect.deleteProperty(process.env, "LLAMA_CPP_MODELS");
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_REL]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready\n`,
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // A spelling that escapes the models root names no catalog row under the
  // raw lookup, so the gate stays unfired and the run reaches the
  // missing-model check for the path it would actually launch.
  test("F3: a spelling that escapes the root leaves the gate unfired", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    const spelling = `../elsewhere/${GLM_REL}`;
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", spelling]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(stderr).toContain(`missing model: ${join(modelsDir, spelling)}\n`);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(true);
  }, 20_000);

  // Kills: dropping the escape guard — the escaping spelling would be
  // replaced by its normalised "../elsewhere/x.gguf", which no row names,
  // so the gate would miss the raw row and the run would go on to the
  // missing-model check. With the guard the raw id is kept, the custom row
  // keyed on that exact spelling is found, and the refusal names it.
  test("F4: an escaping spelling with a raw catalog row is refused under the raw id", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    const spelling = "../elsewhere//escape.gguf";
    const catalogFile = join(tmp, "custom-catalog.tsv");
    writeFileSync(
      catalogFile,
      `escape-raw\tEscape Raw\tcustom\tcustom\tcustom\t${spelling}\tlocal/escape\tgguf\t{"residencyGroup":"${GROUP}"}\n`,
    );
    Object.assign(process.env, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", spelling]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${spelling} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready\n`,
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);
});
