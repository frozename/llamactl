// Part of #517 — RED tests pinning realpath resolution before the pre-spawn
// exclusive-group refusal in `llamactl eval run`. At the pinned base the gate
// canonicalises only lexically, so a symlinked directory or file inside the
// models root misses the builtin z13 row and the run proceeds to the missing
// LLAMA_CPP_BIN check after creating $DEV_STORAGE/eval. Post-fix the gate
// realpaths both the root and the launch file — required because the macOS
// temp root itself is a /var symlink — and a real rel under the root joins
// the lexical catalog candidates after any lexical row. Everything is
// hermetic: temp dirs, symlinked empty GGUFs, a real seeded residency store,
// and no engine binary at all, so an ungated run can never spawn.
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
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GLM_ALIAS_REL = "glm-alias/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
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
let storePath = "";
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

// No engine ever starts in this file, but keeping the loopback probe shared
// with the other eval-gate suites makes an accidental future spawn fail safe.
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

function expectExclusiveRefusal(stderr: string): void {
  expect(stderr).toContain(
    `eval run: residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready\n`,
  );
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-eval-exclusive-realpath-"));
  devStorage = join(tmp, "dev-storage");
  modelsDir = join(tmp, "models");
  storePath = join(tmp, "residency", "operations.sqlite");
  mkdirSync(devStorage, { recursive: true });
  const modelPath = join(modelsDir, GLM_REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "");
  symlinkSync(join(modelsDir, "GLM-5.3-Flash-AJ-GGUF"), join(modelsDir, "glm-alias"), "dir");
  symlinkSync(modelPath, join(modelsDir, "glm-link.gguf"), "file");
  symlinkSync(modelsDir, join(tmp, "models-link"), "dir");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    DEV_STORAGE: devStorage,
    LLAMA_CPP_MODELS: modelsDir,
    LLAMACTL_RESIDENCY_STORE: storePath,
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "missing-custom-catalog.tsv"),
  });
  Reflect.deleteProperty(process.env, "LLAMA_CPP_BIN");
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

describe("#517 eval run realpath exclusive-group refusal", () => {
  // Kills: lexical-only canonicalisation through a symlinked directory — the
  // alias rel has no builtin row, so the occupied z13 group is never checked —
  // or a refusal that names the alias instead of the real builtin rel.
  test("R1: a directory symlink inside the root is refused under the real rel", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_ALIAS_REL]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expectExclusiveRefusal(stderr);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: realpathing directories but not the final file symlink — the link
  // itself is lexically inside the root yet names no catalog row — or a
  // refusal that names the link instead of the real builtin rel.
  test("R2: a file symlink inside the root is refused under the real rel", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", "glm-link.gguf"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expectExclusiveRefusal(stderr);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: lexical-only canonicalisation in the profile-switch branch — the
  // alias never reaches the grouped builtin row, so the nonterminal switch is
  // never inspected — or a refusal that names the alias instead of the real rel.
  test("R3: a directory symlink is refused while a profile switch is in flight", async () => {
    await assertEvalPortFree();
    seedSwitchOp();
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_ALIAS_REL]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${GLM_REL}: profile switch in flight on this node; retry after it settles`,
    );
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);

  // Kills: applying the lexical escape rejection after realpath — the spelling
  // leaves the root lexically but its real path re-enters through models-link —
  // or realpathing only one side on macOS, where /var resolves to /private/var.
  test("R4: a lexical escape whose real path re-enters the root is refused", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    const spelling = `../models-link/${GLM_REL}`;
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", spelling]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expectExclusiveRefusal(stderr);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 20_000);
});

describe("#517 eval run realpath candidate guards", () => {
  // Kills: dropping the beneath-root check on the real rel — the real path of
  // ext/x.gguf is ../outside/x.gguf, and consulting it despite the escape would
  // find this grouped row and refuse a launch that must stay ungated.
  test("G1: a real path that escapes the root stays ungated", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    const outsideDir = join(tmp, "outside");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "x.gguf"), "");
    symlinkSync(outsideDir, join(modelsDir, "ext"), "dir");
    writeCustomCatalog([catalogRow("outside-real", "../outside/x.gguf", true)]);
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", "ext/x.gguf"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(stderr).toContain("LLAMA_CPP_BIN is not set");
    expect(existsSync(join(devStorage, "eval"))).toBe(true);
  }, 20_000);

  // Kills: consulting the real rel before lexical rows — the real rel reaches
  // the grouped builtin z13 row, while the lexical alias row is present and
  // ungrouped and must decide first.
  test("G2: a lexical catalog row decides before the realpath rel", async () => {
    await assertEvalPortFree();
    seedReady("qwen-prod");
    writeCustomCatalog([catalogRow("glm-alias-lexical", GLM_ALIAS_REL, false)]);
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_ALIAS_REL]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(stderr).toContain("LLAMA_CPP_BIN is not set");
    expect(existsSync(join(devStorage, "eval"))).toBe(true);
  }, 20_000);
});
