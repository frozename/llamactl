// Part of #517
import { catalog } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ModelSpec } from "../src/index.js";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import {
  launchGateRefusal,
  matrixExclusiveGroup,
  matrixLaunchRefusal,
} from "../src/matrix/launch-gate.js";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "../src/safe-fs.js";

const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const UNDECLARED_GROUP = "undeclared-custom-group";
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
  const dir = mkdtempSync(join(tmpdir(), "llamactl-eval-matrix-name-realpath-"));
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

describe("matrix launch gate name realpath fallback (#517)", () => {
  function nameThroughLink(link: string): string {
    return `${link}${GLM_REL.slice(GLM_REL.indexOf("/"))}`;
  }

  function seedDirectoryLinkFixture(dir: string): { gguf: string; models: string; name: string } {
    const gguf = seedNameFallbackFixture(dir);
    const models = join(dir, "models");
    writeEmptyFile(join(models, GLM_REL));
    symlinkSync(join(models, "GLM-5.3-Flash-AJ-GGUF"), join(models, "link"), "dir");
    return { gguf, models, name: nameThroughLink("link") };
  }

  function seedRootAliasFixture(dir: string): { gguf: string; models: string; name: string } {
    const gguf = seedNameFallbackFixture(dir);
    const models = join(dir, "models");
    writeEmptyFile(join(models, GLM_REL));
    symlinkSync(models, join(dir, "root-alias"), "dir");
    return { gguf, models, name: `sub/../../root-alias/${GLM_REL}` };
  }

  test("N1 a directory-symlinked name resolves to its real catalog rel", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const { gguf, name } = seedDirectoryLinkFixture(dir);

    expect(launchGateRefusal(name, gguf)).toBe(refusedFor(GLM_REL));
  });

  test("N2 a file-symlinked name resolves to its real catalog rel", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);
    const models = join(dir, "models");
    writeEmptyFile(join(models, GLM_REL));
    symlinkSync(join(models, GLM_REL), join(models, "alias.gguf"));

    expect(launchGateRefusal("alias.gguf", gguf)).toBe(refusedFor(GLM_REL));
  });

  test("N3 a lexical escape reentering through a symlink resolves to its real catalog rel", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const { gguf, name } = seedRootAliasFixture(dir);

    expect(launchGateRefusal(name, gguf)).toBe(refusedFor(GLM_REL));
  });

  test("N4 the matrix entrypoint resolves a directory-symlinked name", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const { gguf, name } = seedDirectoryLinkFixture(dir);

    expect(matrixLaunchRefusal(glmSpec(gguf, name))).toBe(refusedFor(GLM_REL));
  });

  test("N5 the judge-held group resolves through a directory-symlinked name", () => {
    const dir = tempDir();
    const customCatalog = join(dir, "curated-models.tsv");
    writeEmptyFile(customCatalog);
    process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = customCatalog;
    const { gguf, name } = seedDirectoryLinkFixture(dir);

    expect(matrixExclusiveGroup(glmSpec(gguf, name))).toBe(GROUP);
  });

  test("G1 a name whose real path escapes the real root launches", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);
    const models = join(dir, "models");
    const outside = join(dir, "outside");
    writeEmptyFile(join(outside, GLM_REL));
    symlinkSync(outside, join(models, "escape"), "dir");

    expect(launchGateRefusal(`escape/${GLM_REL}`, gguf)).toBeNull();
  });

  test("G2 a dangling symlink name launches without throwing", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);
    const models = join(dir, "models");
    symlinkSync(join(models, "missing.gguf"), join(models, "dangling.gguf"));

    expect(() => launchGateRefusal("dangling.gguf", gguf)).not.toThrow();
    expect(launchGateRefusal("dangling.gguf", gguf)).toBeNull();
  });

  test("G3 a group-less lexical row decides before the realpath fallback", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const { gguf, name } = seedDirectoryLinkFixture(dir);
    writeCustomRows(dir, [{ rel: name }]);

    expect(catalog.findByRel(name)).not.toBeNull();
    expect(catalog.findByRel(name)?.residencyGroup).toBeUndefined();
    expect(launchGateRefusal(name, gguf)).toBeNull();
  });

  test("G4 a raw custom row decides before the realpath fallback", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const { gguf, name } = seedRootAliasFixture(dir);
    writeCustomRows(dir, [{ rel: name, residencyGroup: GROUP }]);

    expect(catalog.findByRel(name)?.residencyGroup).toBe(GROUP);
    expect(launchGateRefusal(name, gguf)).toBe(refusedFor(name));
  });

  test("G3m a group-less raw row decides the judge-held group before the realpath fallback", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const { gguf, name } = seedDirectoryLinkFixture(dir);
    writeCustomRows(dir, [{ rel: name }]);

    expect(catalog.findByRel(name)).not.toBeNull();
    expect(catalog.findByRel(name)?.residencyGroup).toBeUndefined();
    expect(catalog.findByRel(GLM_REL)?.residencyGroup).toBe(GROUP);
    expect(matrixExclusiveGroup(glmSpec(gguf, name))).toBeNull();
  });

  test("G4m a raw custom row decides the judge-held group before the realpath fallback", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const { gguf, name } = seedRootAliasFixture(dir);
    writeCustomRows(dir, [{ rel: name, residencyGroup: UNDECLARED_GROUP }]);

    expect(catalog.findByRel(name)?.residencyGroup).toBe(UNDECLARED_GROUP);
    expect(catalog.findByRel(GLM_REL)?.residencyGroup).toBe(GROUP);
    expect(matrixExclusiveGroup(glmSpec(gguf, name))).toBeNull();
  });

  test("G5 an uncatalogued real file reached through a symlinked name launches", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    const gguf = seedNameFallbackFixture(dir);
    const models = join(dir, "models");
    writeEmptyFile(join(models, "plain", "x.gguf"));
    symlinkSync(join(models, "plain"), join(models, "plink"), "dir");

    expect(launchGateRefusal("plink/x.gguf", gguf)).toBeNull();
  });

  test("G6 the lexical gguf row decides before a symlinked name row", () => {
    const dir = tempDir();
    seedOccupiedStore(dir);
    seedNameFallbackFixture(dir);
    const models = join(dir, "models");
    const gguf = join(models, GLM_REL);
    writeEmptyFile(gguf);
    writeCustomRows(dir, [{ rel: "plain/x.gguf", residencyGroup: GROUP }]);
    expect(catalog.findByRel("plain/x.gguf")?.residencyGroup).toBe(GROUP);
    writeEmptyFile(join(models, "plain", "x.gguf"));
    symlinkSync(join(models, "plain"), join(models, "plink"), "dir");

    expect(launchGateRefusal("plink/x.gguf", gguf)).toBe(refusedFor(GLM_REL));
  });
});
