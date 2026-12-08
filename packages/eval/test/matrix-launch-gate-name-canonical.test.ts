// Part of #517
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
  const dir = mkdtempSync(join(tmpdir(), "llamactl-eval-matrix-name-canonical-"));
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

type CustomRow = {
  rel: string;
  residencyGroup?: string;
};

function writeCustomRows(dir: string, rows: readonly CustomRow[]): void {
  const lines = rows.map((row, index) =>
    catalog.formatCatalogRow({
      id: `custom-gate-row-${String(index)}`,
      label: `Custom gate row ${String(index)}`,
      family: "custom",
      class: "custom",
      scope: "test",
      rel: row.rel,
      repo: `test/custom-gate-row-${String(index)}`,
      format: "gguf",
      ...(row.residencyGroup === undefined ? {} : { residencyGroup: row.residencyGroup }),
    }),
  );
  writeFileSync(join(dir, "curated-models.tsv"), `${lines.join("\n")}\n`);
}

function glmSpec(ggufPath: string, name = "glm-matrix-spec"): ModelSpec {
  return baseModel({ name, gguf_path: ggufPath });
}

function writeEmptyFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

function seedNameFallbackFixture(dir: string): string {
  const models = join(dir, "models");
  mkdirSync(models, { recursive: true });
  process.env["LLAMA_CPP_MODELS"] = models;
  const gguf = join(dir, "elsewhere", "model.gguf");
  writeEmptyFile(gguf);
  return gguf;
}

describe("matrix launch gate canonical name fallback (#517)", () => {
  test("R1 a leading ./ name canonicalizes to the builtin rel", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);

    expect(launchGateRefusal(`./${GLM_REL}`, gguf)).toBe(refusedFor(GLM_REL));
  });

  test("R2 a doubled-slash name canonicalizes to the builtin rel", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);
    const doubled = GLM_REL.replace("/", "//");

    expect(launchGateRefusal(doubled, gguf)).toBe(refusedFor(GLM_REL));
  });

  test("R3 an interior-.. name canonicalizes to the builtin rel", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);
    const interior = `GLM-5.3-Flash-AJ-GGUF/../${GLM_REL}`;

    expect(launchGateRefusal(interior, gguf)).toBe(refusedFor(GLM_REL));
  });

  test("R4 the matrix entrypoint canonicalizes a leading ./ name", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);

    expect(matrixLaunchRefusal(glmSpec(gguf, `./${GLM_REL}`))).toBe(refusedFor(GLM_REL));
  });

  test("R5 the canonical custom row decides before a raw spelling", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    writeCustomRows(dir, [
      { rel: "custom/x.gguf" },
      { rel: "./custom/x.gguf", residencyGroup: GROUP },
    ]);
    const gguf = seedNameFallbackFixture(dir);

    expect(launchGateRefusal("./custom/x.gguf", gguf)).toBeNull();
  });

  test("K1 a raw-only custom row still decides when the canonical spelling is uncatalogued", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    writeCustomRows(dir, [{ rel: "./custom/y.gguf", residencyGroup: GROUP }]);
    const gguf = seedNameFallbackFixture(dir);

    expect(launchGateRefusal("./custom/y.gguf", gguf)).toBe(refusedFor("./custom/y.gguf"));
  });

  test("K2 a name escaping the models root keeps its raw custom row", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    writeCustomRows(dir, [
      { rel: "sub/../../x.gguf", residencyGroup: GROUP },
      { rel: "../x.gguf" },
    ]);
    const gguf = seedNameFallbackFixture(dir);

    expect(launchGateRefusal("sub/../../x.gguf", gguf)).toBe(refusedFor("sub/../../x.gguf"));
  });

  test("K3 an exactly canonical builtin name is refused", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);

    expect(launchGateRefusal(GLM_REL, gguf)).toBe(refusedFor(GLM_REL));
  });

  test("K4 an uncatalogued leading ./ name launches", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);

    expect(launchGateRefusal("./unrelated.gguf", gguf)).toBeNull();
  });

  test("O1 a lexical gguf row with a group decides before a canonical name row", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    writeCustomRows(dir, [{ rel: "gguf/a.gguf", residencyGroup: GROUP }, { rel: "custom/x.gguf" }]);
    const models = join(dir, "models");
    process.env["LLAMA_CPP_MODELS"] = models;
    const gguf = join(models, "gguf", "a.gguf");
    writeEmptyFile(gguf);

    expect(launchGateRefusal("./custom/x.gguf", gguf)).toBe(refusedFor("gguf/a.gguf"));
  });

  test("O2 a real-path gguf row with a group decides before a canonical name row", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    writeCustomRows(dir, [{ rel: "gguf/a.gguf", residencyGroup: GROUP }, { rel: "custom/x.gguf" }]);
    const models = join(dir, "models");
    process.env["LLAMA_CPP_MODELS"] = models;
    const real = join(models, "gguf", "a.gguf");
    writeEmptyFile(real);
    const outside = join(dir, "elsewhere");
    mkdirSync(outside, { recursive: true });
    const linked = join(outside, "a.gguf");
    symlinkSync(real, linked);

    expect(launchGateRefusal("./custom/x.gguf", linked)).toBe(refusedFor("gguf/a.gguf"));
  });

  test("S1 a name that only reaches a catalogued rel through a symlinked subdirectory resolves to that rel", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);
    const models = join(dir, "models");
    const [top = "", ...rest] = GLM_REL.split("/");
    writeEmptyFile(join(models, GLM_REL));
    symlinkSync(join(models, top), join(models, "link"));

    expect(launchGateRefusal(`link/${rest.join("/")}`, gguf)).toBe(refusedFor(GLM_REL));
  });
});
