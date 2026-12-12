// Part of #517 — RED tests pinning the raw-spelling catalog fallback after the
// canonical-rel lookup in `llamactl eval run`. At the pinned base the gate
// normalises the launch spelling but calls catalog.findByRel only on that
// canonical rel, so a custom row keyed on the raw ./, doubled-slash, or
// interior-dot-dot spelling never contributes its residencyGroup; the run
// falls through to ensureEvalRoot and the missing-model check instead of
// refusing before the spawn. Post-fix the first candidate with a catalog row
// decides — canonical first, raw second — and the refusal names the matched
// spelling. Everything is hermetic: temp dirs, a /bin/sh marker binary, a
// real seeded residency store, and a loopback port probe so the base path can
// never send traffic to a live server on 18181.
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

function catalogRow(id: string, rel: string, grouped: boolean): string {
  const meta = grouped ? `\t{"residencyGroup":"${GROUP}"}` : "";
  return `${id}\t${id} label\tcustom\tcustom\tcustom\t${rel}\tlocal/${id}\tgguf${meta}\n`;
}

function writeCustomCatalog(rows: readonly string[]): void {
  const catalogFile = join(tmp, "custom-catalog.tsv");
  writeFileSync(catalogFile, rows.join(""));
  Object.assign(process.env, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
}

function expectRefusal(stderr: string, rel: string): void {
  expect(stderr).toContain(
    `eval run: residency lifecycle refused ${rel} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready\n`,
  );
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-eval-exclusive-raw-fallback-"));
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

describe("#517 eval run raw-spelling catalog fallback", () => {
  // Kills: canonical-only catalog lookup — a grouped row keyed on the exact
  // leading-./ spelling is never seen, so no exclusive-group refusal fires.
  test("RF1: a leading ./ raw row is refused under the raw spelling", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    writeCustomCatalog([catalogRow("x-raw", "./custom/x.gguf", true)]);
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", "./custom/x.gguf"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expectRefusal(stderr, "./custom/x.gguf");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: canonical-only catalog lookup — the doubled slash is normalised
  // away before the only lookup, so the raw row's group never reaches the gate.
  test("RF2: a doubled-slash raw row is refused under the raw spelling", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    writeCustomCatalog([catalogRow("y-raw", "custom//y.gguf", true)]);
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", "custom//y.gguf"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expectRefusal(stderr, "custom//y.gguf");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: canonical-only catalog lookup — the interior dot-dot normalises to
  // custom/z.gguf before the only lookup, so the raw row's group never fires.
  test("RF3: an interior dot-dot raw row is refused under the raw spelling", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    writeCustomCatalog([catalogRow("z-raw", "custom/sub/../z.gguf", true)]);
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", "custom/sub/../z.gguf"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expectRefusal(stderr, "custom/sub/../z.gguf");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);
});

describe("#517 eval run raw-fallback candidate ordering", () => {
  // Kills: raw-first ordering — the ungrouped raw custom row would decide
  // before the canonical builtin z13 row and the occupied group would not fire.
  test("G1: the canonical builtin row wins over an ungrouped raw custom row", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    writeCustomCatalog([catalogRow("glm-raw", `./${GLM_REL}`, false)]);
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", `./${GLM_REL}`]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expectRefusal(stderr, GLM_REL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: raw-only lookup — the canonical custom row's group is skipped when
  // the launch spelling carries a leading ./, so no refusal fires.
  test("G2: a grouped canonical custom row is refused under the canonical rel", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    writeCustomCatalog([catalogRow("x-canonical", "custom/x.gguf", true)]);
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", "./custom/x.gguf"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expectRefusal(stderr, "custom/x.gguf");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: first-candidate-with-a-group ordering — the canonical row is the
  // first candidate with a row even though ungrouped, so the grouped raw row
  // must never be consulted.
  test("G3: an ungrouped canonical row decides before a grouped raw row", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    writeCustomCatalog([
      catalogRow("w-canonical", "custom/w.gguf", false),
      catalogRow("w-raw", "./custom/w.gguf", true),
    ]);
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", "./custom/w.gguf"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(stderr).toContain(`missing model: ${join(modelsDir, "./custom/w.gguf")}\n`);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(true);
  }, 20_000);

  // Kills: grouping or refusing without any catalog row — neither spelling is
  // catalogued, so the launch spelling must proceed to the ordinary
  // missing-model check.
  test("G4: an in-root spelling with no row under either spelling is ungated", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    writeCustomCatalog([]);
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", "./custom/none.gguf"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(stderr).toContain(`missing model: ${join(modelsDir, "./custom/none.gguf")}\n`);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(true);
  }, 20_000);
});
