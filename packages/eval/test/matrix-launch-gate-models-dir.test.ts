import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ModelSpec } from "../src/index.js";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import { matrixLaunchRefusal } from "../src/matrix/launch-gate.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const EXPECTED =
  `residency lifecycle refused ${GLM_REL} downloaded -> loading: ` +
  "ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
const ENV_KEYS = [
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_ROOT",
  "DEV_STORAGE",
  "LLAMACTL_TEST_PROFILE",
  "LLAMACTL_RESIDENCY_STORE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

const dirs: string[] = [];
const savedEnv = new Map<EnvKey, string | undefined>();

beforeEach(() => {
  savedEnv.clear();
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    Reflect.deleteProperty(process.env, key);
  }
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
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-eval-matrix-models-dir-"));
  dirs.push(dir);
  return dir;
}

function baseModel(overrides: Partial<ModelSpec>): ModelSpec {
  return {
    name: "test",
    gguf_path: "/tmp/none.gguf",
    quant: "Q4",
    family: "test",
    size_params: "1b",
    host: "127.0.0.1",
    port: 65501,
    extra_args: [],
    ...overrides,
  };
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

function glmSpec(ggufPath: string, name = "glm-matrix-spec"): ModelSpec {
  return baseModel({ name, gguf_path: ggufPath });
}

describe("matrix launch gate models-dir resolution (#517)", () => {
  // Kills: ignoring LLAMACTL_TEST_PROFILE when LLAMA_CPP_MODELS is unset.
  test("D1 resolves gguf_path under the test-profile models dir", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const profile = join(dir, "profile");
    process.env["LLAMACTL_TEST_PROFILE"] = profile;
    const ggufPath = join(profile, "ai-models/llama.cpp/models", GLM_REL);

    expect(matrixLaunchRefusal(glmSpec(ggufPath))).toBe(EXPECTED);
  });

  // Kills: ignoring DEV_STORAGE when LLAMA_CPP_MODELS is unset.
  test("D2 resolves gguf_path under the DEV_STORAGE default models dir", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const devStorage = join(dir, "ds");
    process.env["DEV_STORAGE"] = devStorage;
    const ggufPath = join(devStorage, "ai-models/llama.cpp/models", GLM_REL);

    expect(matrixLaunchRefusal(glmSpec(ggufPath))).toBe(EXPECTED);
  });

  // Kills: ignoring LLAMA_CPP_ROOT when LLAMA_CPP_MODELS is unset.
  test("D3 resolves gguf_path under the LLAMA_CPP_ROOT models dir", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const llamaCppRoot = join(dir, "root");
    process.env["LLAMA_CPP_ROOT"] = llamaCppRoot;
    const ggufPath = join(llamaCppRoot, "models", GLM_REL);

    expect(matrixLaunchRefusal(glmSpec(ggufPath))).toBe(EXPECTED);
  });

  // Kills: treating an empty LLAMA_CPP_MODELS as an explicit models root.
  test("D4 treats an empty LLAMA_CPP_MODELS as unset and uses DEV_STORAGE", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const devStorage = join(dir, "ds");
    process.env["LLAMA_CPP_MODELS"] = "";
    process.env["DEV_STORAGE"] = devStorage;
    const ggufPath = join(devStorage, "ai-models/llama.cpp/models", GLM_REL);

    expect(matrixLaunchRefusal(glmSpec(ggufPath))).toBe(EXPECTED);
  });

  // Kills: letting a default models root override an explicit LLAMA_CPP_MODELS.
  test("P1 an explicit LLAMA_CPP_MODELS wins over default roots", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const explicitModels = join(dir, "explicit");
    const devStorage = join(dir, "ds");
    process.env["LLAMA_CPP_MODELS"] = explicitModels;
    process.env["DEV_STORAGE"] = devStorage;

    expect(matrixLaunchRefusal(glmSpec(join(explicitModels, GLM_REL)))).toBe(EXPECTED);
    expect(
      matrixLaunchRefusal(
        glmSpec(join(devStorage, "ai-models/llama.cpp/models", GLM_REL), "glm-matrix-spec"),
      ),
    ).toBeNull();
  });

  // Kills: dropping the catalog-rel model-name fallback for paths outside the models root.
  test("P2 a gguf outside the models root still resolves by catalog-rel name", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    process.env["DEV_STORAGE"] = join(dir, "ds");
    const ggufPath = join(dir, "outside", "glm.gguf");

    expect(matrixLaunchRefusal(glmSpec(ggufPath, GLM_REL))).toBe(EXPECTED);
  });

  // Kills: creating or requiring a residency store for the pre-spawn gate.
  test("P3 a missing residency store allows the launch", () => {
    const dir = tempDir();
    const storePath = seedOccupiedStore(dir);
    const devStorage = join(dir, "ds");
    process.env["DEV_STORAGE"] = devStorage;
    const ggufPath = join(devStorage, "ai-models/llama.cpp/models", GLM_REL);
    rmSync(storePath, { force: true });

    expect(matrixLaunchRefusal(glmSpec(ggufPath))).toBeNull();
  });

  // Kills: refusing uncatalogued models merely because they live under the models root.
  test("P4 an uncatalogued gguf under the default models root allows the launch", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const devStorage = join(dir, "ds");
    process.env["DEV_STORAGE"] = devStorage;
    const ggufPath = join(devStorage, "ai-models/llama.cpp/models", "unrelated/model.gguf");

    expect(matrixLaunchRefusal(glmSpec(ggufPath, "unrelated-model"))).toBeNull();
  });
});
