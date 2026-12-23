// Part of #517
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import { runContextRetrievalWithServer } from "../src/runners/context-retrieval.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
const PORT = 65437;
const SENTINEL = "org/secret-repo-517";
const ENV_KEYS = [
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_ROOT",
  "DEV_STORAGE",
  "LLAMACTL_TEST_PROFILE",
  "LLAMACTL_RESIDENCY_STORE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
  "LLAMA_ARG_MODEL",
  "LLAMA_ARG_HF_FILE",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

type LaunchFixture = {
  binary: string;
  dir: string;
  marker: string;
  models: string;
};

const dirs: string[] = [];
const savedEnv = new Map<EnvKey, string | undefined>();

beforeEach(() => {
  savedEnv.clear();
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    Reflect.deleteProperty(process.env, key);
  }
  rmSync(`/tmp/context-retrieval-${String(PORT)}.log`, { force: true });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.length = 0;
  rmSync(`/tmp/context-retrieval-${String(PORT)}.log`, { force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-context-retrieval-env-gate-"));
  dirs.push(dir);
  return dir;
}

function seedReady(model: string, storePath: string): void {
  mkdirSync(dirname(storePath), { recursive: true });
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    for (const to of ["downloaded", "loading", "warming", "ready"] as const) {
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

function seedOccupiedStore(dir: string): string {
  const storePath = join(dir, "residency", "operations.sqlite");
  const customCatalog = join(dir, "curated-models.tsv");
  writeFileSync(customCatalog, "");
  process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = customCatalog;
  seedReady("qwen-prod", storePath);
  return storePath;
}

function useMissingStore(dir: string): string {
  const storePath = join(dir, "residency", "operations.sqlite");
  const customCatalog = join(dir, "curated-models.tsv");
  writeFileSync(customCatalog, "");
  process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = customCatalog;
  return storePath;
}

function refusedFor(rel: string): string {
  return (
    `residency lifecycle refused ${rel} downloaded -> loading: ` +
    `ExclusiveGroupOccupied: exclusive group ${GROUP} is held by qwen-prod in state ready`
  );
}

async function assertPortFree(port: number): Promise<void> {
  const busy = await new Promise<boolean>((resolvePromise) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolvePromise(true);
    });
    socket.once("error", () => {
      resolvePromise(false);
    });
  });
  if (busy) {
    throw new Error(`port ${String(port)} busy; refusing to run eval RED case`);
  }
}

function launchFixture(): LaunchFixture {
  const dir = tempDir();
  const models = join(dir, "models");
  process.env["LLAMA_CPP_MODELS"] = models;
  const modelPath = join(models, GLM_REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "");
  const marker = join(dir, "spawned.marker");
  const binary = join(dir, "bin", "llama-server");
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, `#!/bin/sh\nprintf spawned > '${marker}'\nexit 1\n`);
  chmodSync(binary, 0o755);
  return { binary, dir, marker, models };
}

function subprocessEnv(
  fixture: LaunchFixture,
  storePath: string,
  extraEnv: Record<string, string> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of ENV_KEYS) {
    Reflect.deleteProperty(env, key);
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith("LLAMA_ARG_")) {
      Reflect.deleteProperty(env, key);
    }
  }
  env["LLAMA_CPP_BIN"] = dirname(fixture.binary);
  env["LLAMA_CPP_MODELS"] = fixture.models;
  env["DEV_STORAGE"] = join(fixture.dir, "dev");
  env["LLAMACTL_RESIDENCY_STORE"] = storePath;
  env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(fixture.dir, "curated-models.tsv");
  Object.assign(env, extraEnv);
  return env;
}

function spawnCliStub(
  fixture: LaunchFixture,
  storePath: string,
  extraEnv: Record<string, string> = {},
): {
  exitCode: number;
  stderr: string;
} {
  const repoRoot = resolve(import.meta.dir, "../../..");
  const proc = Bun.spawnSync([process.execPath, "packages/eval/src/cli-stub.ts", GLM_REL], {
    cwd: repoRoot,
    env: subprocessEnv(fixture, storePath, extraEnv),
    timeout: 25_000,
  });
  return {
    exitCode: proc.exitCode,
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error: unknown) {
    return error;
  }
}

function expectRejectionError(error: unknown): string {
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

async function expectCliEnvRefusal(variable: string, value: string): Promise<void> {
  await assertPortFree(18181);
  const fixture = launchFixture();
  const storePath = useMissingStore(fixture.dir);

  const proc = spawnCliStub(fixture, storePath, { [variable]: value });

  expect(proc.exitCode).not.toBe(0);
  expect(proc.stderr).toContain(`cli-stub: ${variable} is set in the environment`);
  expect(proc.stderr).not.toContain(SENTINEL);
  expect(existsSync(fixture.marker)).toBe(false);
  expect(existsSync(join(fixture.dir, "dev", "eval"))).toBe(false);
}

describe("context retrieval model-source environment refusal (#517)", () => {
  test.each(["LLAMA_ARG_MODEL_URL", "LLAMA_ARG_HF_REPO", "LLAMA_ARG_DOCKER_REPO"])(
    "R1 in-process retrieval refuses %s before spawning",
    async (variable) => {
      await assertPortFree(PORT);
      const fixture = launchFixture();
      useMissingStore(fixture.dir);
      process.env[variable] = SENTINEL;

      const message = expectRejectionError(
        await rejectionOf(
          runContextRetrievalWithServer(fixture.binary, join(fixture.models, GLM_REL), PORT),
        ),
      );

      expect(message).toContain(`${variable} is set in the environment`);
      expect(message).not.toContain(SENTINEL);
      expect(existsSync(fixture.marker)).toBe(false);
      expect(existsSync(`/tmp/context-retrieval-${String(PORT)}.log`)).toBe(false);
    },
  );

  test("R2 cli-stub retrieval refuses LLAMA_ARG_HF_REPO before spawning", async () => {
    await expectCliEnvRefusal("LLAMA_ARG_HF_REPO", SENTINEL);
  }, 30_000);

  test("R3 cli-stub retrieval refuses LLAMA_ARG_DOCKER_REPO before spawning", async () => {
    await expectCliEnvRefusal("LLAMA_ARG_DOCKER_REPO", "x");
  }, 30_000);

  test("G1 the occupied exclusive-group refusal takes precedence over the environment refusal", async () => {
    await assertPortFree(PORT);
    const fixture = launchFixture();
    seedOccupiedStore(fixture.dir);
    process.env["LLAMA_ARG_HF_REPO"] = SENTINEL;

    const message = expectRejectionError(
      await rejectionOf(
        runContextRetrievalWithServer(fixture.binary, join(fixture.models, GLM_REL), PORT),
      ),
    );

    expect(message).toBe(refusedFor(GLM_REL));
    expect(message).not.toContain("LLAMA_ARG_HF_REPO is set in the environment");
    expect(existsSync(fixture.marker)).toBe(false);
  });

  test("G2 an empty LLAMA_ARG_HF_REPO still reaches the engine", async () => {
    await assertPortFree(PORT);
    const fixture = launchFixture();
    useMissingStore(fixture.dir);
    process.env["LLAMA_ARG_HF_REPO"] = "";

    const message = expectRejectionError(
      await rejectionOf(
        runContextRetrievalWithServer(fixture.binary, join(fixture.models, GLM_REL), PORT),
      ),
    );

    expect(message).toMatch(/server died during startup/);
    expect(existsSync(fixture.marker)).toBe(true);
  });

  test("G3 LLAMA_ARG_MODEL and LLAMA_ARG_HF_FILE still reach the engine", async () => {
    await assertPortFree(PORT);
    const fixture = launchFixture();
    useMissingStore(fixture.dir);
    process.env["LLAMA_ARG_MODEL"] = "/elsewhere/x.gguf";
    process.env["LLAMA_ARG_HF_FILE"] = "x.gguf";

    const message = expectRejectionError(
      await rejectionOf(
        runContextRetrievalWithServer(fixture.binary, join(fixture.models, GLM_REL), PORT),
      ),
    );

    expect(message).toMatch(/server died during startup/);
    expect(existsSync(fixture.marker)).toBe(true);
  });
});
