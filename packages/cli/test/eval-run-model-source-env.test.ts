// Part of #517
// RED tests pinning the eval-run refusal when llama-server model-source
// environment variables would make the sandbox engine load a different model
// than the rel the exclusive residency-group gate checks. At the pinned base
// there is no environment gate: a local run creates $DEV_STORAGE/eval, spawns
// the marker binary, and then fails in waitForHealth because that binary exits.
// Post-fix the refusal precedes ensureEvalRoot, so neither the eval root nor
// the marker exists. Everything is hermetic: temp dirs, a /bin/sh marker
// binary, a real seeded residency store, and one ephemeral loopback server for
// the --url guard.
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
  readFileSync,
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
const SUFFIX =
  "is set in the environment; the sandbox llama-server would take its model from it instead of the rel the #517 exclusive residency-group gate checks";

const ENV_KEYS = [
  "DEV_STORAGE",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_BIN",
  "LLAMACTL_RESIDENCY_STORE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
  "LLAMA_ARG_MODEL",
  "LLAMA_ARG_HF_FILE",
] as const;

const MODEL_SOURCE_ENV_KEYS = [
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
  "LLAMA_ARG_MODEL",
  "LLAMA_ARG_HF_FILE",
] as const;

let tmp = "";
let devStorage = "";
let modelsDir = "";
let binDir = "";
let storePath = "";
let markerPath = "";
let savedCwd = "";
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

// spawnServer hard-codes port 18181 for local runs. The fake binary exits
// before binding, but a pre-existing listener would still make a regression
// that wrongly reached the network ambiguous.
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
    throw new Error("port 18181 busy");
  }
}

function markerLines(): string[] {
  if (!existsSync(markerPath)) return [];
  const text = readFileSync(markerPath, "utf8").trim();
  return text === "" ? [] : text.split("\n");
}

function expectNoEnvRefusal(stderr: string): void {
  expect(stderr).not.toContain("is set in the environment");
}

async function expectModelSourceEnvRefusal(name: string, value: string): Promise<void> {
  process.env[name] = value;
  const { result, stderr } = await captureProcessStreams(() =>
    runEval(["run", GLM_REL]).catch((e: unknown) => `threw: ${String(e)}`),
  );
  expect(result).toBe(1);
  expect(stderr).toContain(`eval run: ${name} ${SUFFIX}\n`);
  expect(stderr).not.toContain(value);
  expect(existsSync(markerPath)).toBe(false);
  expect(existsSync(join(devStorage, "eval"))).toBe(false);
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-eval-model-source-env-"));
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
  writeFileSync(serverPath, `#!/bin/sh\necho "$@" >> "${markerPath}"\nexit 0\n`);
  chmodSync(serverPath, 0o755);
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    DEV_STORAGE: devStorage,
    LLAMA_CPP_MODELS: modelsDir,
    LLAMA_CPP_BIN: binDir,
    LLAMACTL_RESIDENCY_STORE: storePath,
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "missing.tsv"),
  });
  for (const key of MODEL_SOURCE_ENV_KEYS) {
    Reflect.deleteProperty(process.env, key);
  }
  resetGlobals();

  savedCwd = process.cwd();
  process.chdir(tmp);
  mkdirSync(join("docs", "superpowers", "specs"), { recursive: true });
  await assertEvalPortFree();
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
  if (savedCwd !== "") {
    process.chdir(savedCwd);
    savedCwd = "";
  }
  if (tmp !== "") {
    rmSync(tmp, { recursive: true, force: true });
    tmp = "";
  }
});

describe("#517 eval run model-source environment refusal", () => {
  // Kills: no inherited HF-repo gate before the first local spawn.
  test("R1a: LLAMA_ARG_HF_REPO refuses before ensureEvalRoot and before spawning", async () => {
    await expectModelSourceEnvRefusal("LLAMA_ARG_HF_REPO", "secret-org/secret-repo:Q4_K_M");
  }, 60_000);

  // Kills: no inherited model-url gate before the first local spawn.
  test("R1b: LLAMA_ARG_MODEL_URL refuses before ensureEvalRoot and before spawning", async () => {
    await expectModelSourceEnvRefusal("LLAMA_ARG_MODEL_URL", "https://example.invalid/secret.gguf");
  }, 60_000);

  // Kills: no inherited docker-repo gate before the first local spawn.
  test("R1c: LLAMA_ARG_DOCKER_REPO refuses before ensureEvalRoot and before spawning", async () => {
    await expectModelSourceEnvRefusal("LLAMA_ARG_DOCKER_REPO", "secretns/secret-model");
  }, 60_000);

  // Kills: a gate inside the per-ub loop rather than before ensureEvalRoot.
  // The refusal must print once even though --all has two spawn passes.
  test("R2: --all prints one environment refusal and spawns neither pass", async () => {
    process.env["LLAMA_ARG_MODEL_URL"] = "https://example.invalid/secret.gguf";
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_REL, "--all"]).catch((e: unknown) => `threw: ${String(e)}`),
    );
    expect(result).toBe(1);
    const refusalLine = `eval run: LLAMA_ARG_MODEL_URL ${SUFFIX}\n`;
    expect(stderr.split(refusalLine).length - 1).toBe(1);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(devStorage, "eval"))).toBe(false);
  }, 60_000);

  // Guard: LLAMA_ARG_MODEL is overridden by the explicit --model spawnServer
  // always passes, so it cannot select the artifact by itself.
  test("G1: LLAMA_ARG_MODEL alone is not refused", async () => {
    process.env["LLAMA_ARG_MODEL"] = "other.gguf";
    const { stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_REL]).catch((e: unknown) => `threw: ${String(e)}`),
    );
    const lines = markerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("-ub 512");
    expectNoEnvRefusal(stderr);
  }, 60_000);

  // Guard: llama.cpp treats an empty model-source env value as unset.
  test("G2: an empty LLAMA_ARG_HF_REPO is not refused", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "";
    await captureProcessStreams(() =>
      runEval(["run", GLM_REL]).catch((e: unknown) => `threw: ${String(e)}`),
    );
    expect(markerLines()).toHaveLength(1);
  }, 60_000);

  // Guard: LLAMA_ARG_HF_FILE only selects a file when a repo is also selected;
  // alone it cannot replace the explicit model path.
  test("G3: LLAMA_ARG_HF_FILE alone is not refused", async () => {
    process.env["LLAMA_ARG_HF_FILE"] = "x.gguf";
    await captureProcessStreams(() =>
      runEval(["run", GLM_REL]).catch((e: unknown) => `threw: ${String(e)}`),
    );
    expect(markerLines()).toHaveLength(1);
  }, 60_000);

  // Guard: the residency gate retains precedence, so an occupied group reports
  // the lifecycle refusal rather than the inherited-environment refusal.
  test("G4: the exclusive residency-group refusal wins over the environment refusal", async () => {
    seedReady("qwen-prod");
    process.env["LLAMA_ARG_HF_REPO"] = "secret-org/secret-repo:Q4_K_M";
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_REL]).catch((e: unknown) => `threw: ${String(e)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied`,
    );
    expectNoEnvRefusal(stderr);
    expect(existsSync(markerPath)).toBe(false);
  }, 60_000);

  // Guard: --url spawns nothing, so an inherited model-source env var cannot
  // change which artifact the remote engine loaded.
  test("G5: a --url run is not refused by LLAMA_ARG_HF_REPO", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "secret-org/secret-repo:Q4_K_M";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (req.method === "GET" && path === "/health") {
          return new Response(null, { status: 200 });
        }
        if (req.method === "POST" && path === "/v1/chat/completions") {
          return Response.json({
            choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            timings: { predicted_per_second: 10, predicted_n: 1 },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const port = server.port;
      const { result, stderr } = await captureProcessStreams(() =>
        runEval(["run", GLM_REL, "--url", `http://127.0.0.1:${String(port)}`]).catch(
          (e: unknown) => `threw: ${String(e)}`,
        ),
      );
      expect(result).toBe(0);
      expectNoEnvRefusal(stderr);
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      await server.stop(true);
    }
  }, 60_000);
});
