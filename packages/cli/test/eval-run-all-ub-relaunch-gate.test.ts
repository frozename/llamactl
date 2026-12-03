// Part of #517 — RED tests pinning the residency gate on every local
// `llamactl eval run --all` relaunch. At the pinned base the pre-spawn gate
// runs once before the -ub 256 pass, so a group occupation or profile switch
// seeded during that pass is invisible when the -ub 512 engine spawns: the
// run exits 0 and the marker has two lines. Post-fix the second spawn is
// refused, the run exits 1, and the marker stops at one line. Everything is
// hermetic: temp dirs, a /bin/sh marker binary, a real seeded residency
// store, and an in-process loopback server on the port spawnServer
// hard-codes.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import { runEval } from "../src/commands/eval.js";
import { resetGlobals } from "../src/dispatcher.js";
import nodeFs, {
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
let savedCwd = "";
let savedEnv: Record<string, string | undefined> = {};
let server: ReturnType<typeof Bun.serve> | null = null;
let onFirstChat: (() => void) | null = null;
let firstChatHookFired = false;
let chatRequestsAfterFirstHook = 0;
let markerBaseline = 0;
let awaitingFirstChatAfterHealth = false;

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

// spawnServer hard-codes port 18181; the in-process fake owns that port for
// the test, and a pre-existing listener would make the bind ambiguous.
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

// The first chat after each health probe holds its response until the new
// marker append lands, so killServer can never race the shell process's
// echo. This keeps the ordering deterministic without sleeping or changing
// the unconditional health response. The watch is on the temp dir because
// the first append is also the marker file's creation.
function waitForMarkerLines(count: number): Promise<void> {
  if (markerLines().length >= count) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const watcher = nodeFs.watch(tmp, () => {
      if (settled || markerLines().length < count) return;
      settled = true;
      watcher.close();
      resolve();
    });
    if (markerLines().length >= count) {
      settled = true;
      watcher.close();
      resolve();
    }
  });
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-eval-relaunch-gate-"));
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
  writeFileSync(serverPath, `#!/bin/sh\necho "$@" >> "${markerPath}"\nexec sleep 60\n`);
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
  resetGlobals();

  savedCwd = process.cwd();
  process.chdir(tmp);
  mkdirSync(join("docs", "superpowers", "specs"), { recursive: true });

  onFirstChat = null;
  firstChatHookFired = false;
  chatRequestsAfterFirstHook = 0;
  markerBaseline = 0;
  awaitingFirstChatAfterHealth = false;
  await assertEvalPortFree();
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: EVAL_PORT,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (req.method === "GET" && path === "/health") {
          awaitingFirstChatAfterHealth = true;
          return new Response(null, { status: 200 });
        }
        if (req.method === "POST" && path === "/v1/chat/completions") {
          if (!firstChatHookFired) {
            firstChatHookFired = true;
            const hook = onFirstChat;
            onFirstChat = null;
            hook?.();
          }
          if (awaitingFirstChatAfterHealth) {
            await waitForMarkerLines(markerBaseline + 1);
            markerBaseline = markerLines().length;
            awaitingFirstChatAfterHealth = false;
          }
          chatRequestsAfterFirstHook += 1;
          return Response.json({
            choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            timings: { predicted_per_second: 10, predicted_n: 1 },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
  } catch {
    throw new Error("port 18181 busy");
  }
  if (server.port !== EVAL_PORT) {
    throw new Error("port 18181 busy");
  }
});

afterEach(async () => {
  if (server !== null) {
    await server.stop(true);
    server = null;
  }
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

describe("#517 eval run --all ub relaunch residency gate", () => {
  // Kills: the gate running only once before the -ub 256 pass — the -ub 512
  // relaunch then spawns into a group that became occupied mid-run.
  test("R1: an exclusive group occupied during -ub 256 refuses the -ub 512 relaunch", async () => {
    onFirstChat = (): void => {
      seedReady("qwen-prod");
    };
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_REL, "--all"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready\n`,
    );
    const lines = markerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("-ub 256");
    expect(lines.some((line) => line.includes("-ub 512"))).toBe(false);
  }, 60_000);

  // Kills: the relaunch gate checking lifecycle rows but dropping the
  // nonterminal profile-switch operation.
  test("R2: a profile switch started during -ub 256 refuses the -ub 512 relaunch", async () => {
    onFirstChat = (): void => {
      seedSwitchOp();
    };
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_REL, "--all"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(
      `eval run: residency lifecycle refused ${GLM_REL}: profile switch in flight on this node; retry after it settles`,
    );
    const lines = markerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("-ub 256");
    expect(lines.some((line) => line.includes("-ub 512"))).toBe(false);
  }, 60_000);

  // Guard: without a mid-run mutation both passes must still run in order.
  test("G1: an uncontended --all run launches -ub 256 and then -ub 512", async () => {
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_REL, "--all"]).catch((error: unknown) => `threw: ${String(error)}`),
    );
    expect(result).toBe(0);
    const lines = markerLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("-ub 256");
    expect(lines[1]).toContain("-ub 512");
    expect(stderr).not.toContain("residency lifecycle refused");
  }, 60_000);

  // Guard: --url spawns nothing, so its gate group is undefined even when
  // the group becomes occupied during the first pass.
  test("G2: a --url --all run is not refused by a mid-run group occupation", async () => {
    let seedCompleted = false;
    onFirstChat = (): void => {
      seedReady("qwen-prod");
      seedCompleted = true;
    };
    const { result, stderr } = await captureProcessStreams(() =>
      runEval(["run", GLM_REL, "--all", "--url", "http://127.0.0.1:18181"]).catch(
        (error: unknown) => `threw: ${String(error)}`,
      ),
    );
    expect(result).toBe(0);
    expect(existsSync(markerPath)).toBe(false);
    expect(stderr).not.toContain("residency lifecycle refused");
    expect(seedCompleted).toBe(true);
    expect(chatRequestsAfterFirstHook).toBeGreaterThan(0);
  }, 60_000);
});
