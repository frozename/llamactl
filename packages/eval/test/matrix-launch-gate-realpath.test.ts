import { catalog } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ModelSpec } from "../src/index.js";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import { launchGateRefusal, matrixLaunchRefusal } from "../src/matrix/launch-gate.js";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "../src/safe-fs.js";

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
  const dir = mkdtempSync(join(tmpdir(), "llamactl-eval-matrix-realpath-"));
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

function refusedFor(rel: string): string {
  return (
    `residency lifecycle refused ${rel} downloaded -> loading: ` +
    `ExclusiveGroupOccupied: exclusive group ${GROUP} is held by qwen-prod in state ready`
  );
}

function writeCustomRow(dir: string, rel: string): void {
  const row = catalog.formatCatalogRow({
    id: "custom-gate-row",
    label: "Custom gate row",
    family: "custom",
    class: "custom",
    scope: "test",
    rel,
    repo: "test/custom-gate-row",
    format: "gguf",
    residencyGroup: GROUP,
  });
  writeFileSync(join(dir, "curated-models.tsv"), `${row}\n`);
}

function glmSpec(ggufPath: string, name = "glm-matrix-spec"): ModelSpec {
  return baseModel({ name, gguf_path: ggufPath });
}

function writeEmptyFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

function writeGlm(root: string): string {
  const path = join(root, GLM_REL);
  writeEmptyFile(path);
  return path;
}

type LinkedModelsRoot = {
  linkModels: string;
  realGlm: string;
  realModels: string;
};

function seedLinkedModelsRoot(dir: string): LinkedModelsRoot {
  const realModels = join(dir, "real-models");
  const linkModels = join(dir, "link-models");
  const realGlm = writeGlm(realModels);
  symlinkSync(realModels, linkModels, "dir");
  return { linkModels, realGlm, realModels };
}

describe("matrix launch gate realpath resolution (#517)", () => {
  // Kills: resolving only the lexical root, so a symlinked LLAMA_CPP_MODELS misses real paths beneath it.
  test("S1 a symlinked LLAMA_CPP_MODELS root still maps the real gguf path to its catalog rel", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const { linkModels, realGlm } = seedLinkedModelsRoot(dir);
    process.env["LLAMA_CPP_MODELS"] = linkModels;

    expect(matrixLaunchRefusal(glmSpec(realGlm))).toBe(EXPECTED);
  });

  // Kills: resolving only the lexical gguf path, so an aliased spelling misses the real models root.
  test("S2 a gguf_path spelled through an alias of the models dir maps to its catalog rel", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const realModels = join(dir, "real-models");
    writeGlm(realModels);
    const alias = join(dir, "alias");
    symlinkSync(realModels, alias, "dir");
    process.env["LLAMA_CPP_MODELS"] = realModels;

    expect(matrixLaunchRefusal(glmSpec(join(alias, GLM_REL)))).toBe(EXPECTED);
  });

  // Kills: fixing only the matrix wrapper while `eval perf --launch` keeps the lexical mapping.
  test("S3 eval perf --launch shares the realpath mapping", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const { linkModels, realGlm } = seedLinkedModelsRoot(dir);
    process.env["LLAMA_CPP_MODELS"] = linkModels;

    expect(launchGateRefusal("glm-perf-model", realGlm)).toBe(EXPECTED);
  });

  // Kills: using only realpath, which would miss a catalog rel spelled lexically beneath the root.
  test("G1 lexical match wins when a rel subdirectory is symlinked off the root", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const models = join(dir, "models");
    mkdirSync(models, { recursive: true });
    writeGlm(join(dir, "ssd"));
    symlinkSync(
      join(dir, "ssd", "GLM-5.3-Flash-AJ-GGUF"),
      join(models, "GLM-5.3-Flash-AJ-GGUF"),
      "dir",
    );
    process.env["LLAMA_CPP_MODELS"] = models;

    expect(matrixLaunchRefusal(glmSpec(join(models, GLM_REL)))).toBe(EXPECTED);
  });

  // Kills: an unconditional realpathSync on a missing gguf path.
  test("G2 a missing gguf outside the root falls back to the name without throwing", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const realModels = join(dir, "real-models");
    mkdirSync(realModels, { recursive: true });
    process.env["LLAMA_CPP_MODELS"] = realModels;
    const ggufPath = join(dir, "elsewhere", "missing.gguf");

    expect(() => matrixLaunchRefusal(glmSpec(ggufPath, "unrelated-model"))).not.toThrow();
    expect(matrixLaunchRefusal(glmSpec(ggufPath, "unrelated-model"))).toBeNull();
  });

  // Kills: replacing the name fallback with null whenever the path maps beneath the real root.
  test("G3 an uncatalogued file under the real root keeps the name fallback", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const { linkModels, realModels } = seedLinkedModelsRoot(dir);
    process.env["LLAMA_CPP_MODELS"] = linkModels;
    const ggufPath = join(realModels, "other", "x.gguf");
    writeEmptyFile(ggufPath);

    expect(matrixLaunchRefusal(glmSpec(ggufPath, GLM_REL))).toBe(EXPECTED);
  });

  // Kills: matching the catalog rel by suffix instead of containment beneath the real models root.
  test("G4 a real gguf outside the real root with an uncatalogued name launches", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const realModels = join(dir, "real-models");
    mkdirSync(realModels, { recursive: true });
    const linkModels = join(dir, "link-models");
    symlinkSync(realModels, linkModels, "dir");
    process.env["LLAMA_CPP_MODELS"] = linkModels;
    const ggufPath = writeGlm(join(dir, "outside"));

    expect(matrixLaunchRefusal(glmSpec(ggufPath, "unrelated-model"))).toBeNull();
  });

  // Kills: an unconditional realpathSync on a missing models root.
  test("G5 a missing models root does not throw", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    process.env["LLAMA_CPP_MODELS"] = join(dir, "no-such-root");
    const ggufPath = writeGlm(join(dir, "alias-target"));

    expect(() => matrixLaunchRefusal(glmSpec(ggufPath, "unrelated-model"))).not.toThrow();
    expect(matrixLaunchRefusal(glmSpec(ggufPath, "unrelated-model"))).toBeNull();
  });

  // Kills: dropping the containment guard on either branch, so a `../` catalog rel matches a gguf outside the root.
  test("C1 a custom row whose rel starts with ../ does not match the real gguf outside the models root", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const rel = join("..", "outside", "x.gguf");
    writeCustomRow(dir, rel);
    const models = join(dir, "models");
    mkdirSync(models, { recursive: true });
    const ggufPath = join(dir, "outside", "x.gguf");
    writeEmptyFile(ggufPath);
    process.env["LLAMA_CPP_MODELS"] = models;

    expect(catalog.findByRel(rel)?.residencyGroup).toBe(GROUP);
    expect(matrixLaunchRefusal(glmSpec(ggufPath, "unrelated-model"))).toBeNull();
  });

  // Kills: a bare `startsWith("..")` lexical guard that rejects a top-level entry named `..cache`.
  // The `..cache` dir is symlinked off the root, so only the lexical branch can match.
  test("C2 a lexical top-level entry whose name starts with .. is beneath the root", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const rel = join("..cache", "x.gguf");
    writeCustomRow(dir, rel);
    const models = join(dir, "models");
    mkdirSync(models, { recursive: true });
    writeEmptyFile(join(dir, "ssd", "x.gguf"));
    symlinkSync(join(dir, "ssd"), join(models, "..cache"), "dir");
    const ggufPath = join(models, rel);
    process.env["LLAMA_CPP_MODELS"] = models;

    expect(matrixLaunchRefusal(glmSpec(ggufPath, "unrelated-model"))).toBe(refusedFor(rel));
  });

  // Kills: a bare `startsWith("..")` real-path guard that rejects a top-level entry named `..cache`.
  test("C3 a real-path top-level entry whose name starts with .. is beneath the real root", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const rel = join("..cache", "x.gguf");
    writeCustomRow(dir, rel);
    const realModels = join(dir, "real-models");
    const linkModels = join(dir, "link-models");
    const ggufPath = join(realModels, rel);
    writeEmptyFile(ggufPath);
    symlinkSync(realModels, linkModels, "dir");
    process.env["LLAMA_CPP_MODELS"] = linkModels;

    expect(matrixLaunchRefusal(glmSpec(ggufPath, "unrelated-model"))).toBe(refusedFor(rel));
  });
});
