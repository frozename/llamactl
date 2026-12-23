/**
 * Part of #517
 *
 * RED at 2828e133af27c9b3137950512544b26dcb074969:
 * - R1: a directory-symlink ModelRun target does not inherit the canonical catalog group.
 * - R2: a file-symlink ModelRun target does not inherit the canonical catalog group.
 * - R3: a lexical escape whose real path re-enters the models root stays unmapped.
 * - R4: a directory-symlink ModelHost hosted rel does not inherit the canonical catalog group.
 * - R5: realpath peers miss ExclusiveGroupConflict because the aliased peer is group-less.
 * - R6: the residency-profiles readout is group-less for a directory-symlink ModelHost rel.
 * Green guards:
 * - G1: a real path escaping the real models root stays unmapped even when an escaping
 *   custom catalog row is keyed on that relative spelling.
 * - G2: a dangling symlink is a miss, never an error.
 * - G3: an ungrouped lexical row keyed on the alias spelling decides before the grouped
 *   realpath row.
 * - G4: a padded residency-group label wins over an uncatalogued aliased rel.
 * - G5: a normalization-changing escape with no file on disk stays unmapped.
 *
 * Every RED failure is an expect assertion: imports are static, the implementation
 * modules already exist, and no case depends on a thrown exception.
 */
import type { PlannerWorkload, ProfileSwitchRequest } from "@llamactl/core/residency/planner";

import { planProfileSwitch } from "@llamactl/core/residency/planner";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type {
  BuildProfileSwitchRequestInput,
  ObservedWorkloadState,
} from "../../src/residency/coordinator.js";
import type { ModelHostManifest } from "../../src/workload/modelhost-schema.js";
import type { ModelRun } from "../../src/workload/schema.js";

import {
  buildProfileSwitchRequest,
  catalogResidencyGroupOf,
} from "../../src/residency/coordinator.js";
import { buildResidencyProfiles } from "../../src/residency/profiles.js";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "../../src/safe-fs.js";
import { ModelHostManifestSchema } from "../../src/workload/modelhost-schema.js";
import { ModelRunSchema } from "../../src/workload/schema.js";

const NODE = "n1";
const NOW_MS = 1_000_000_000;
const GROUP = "z13-large-gpu";
const GROUP_LABEL = "llamactl.io/residency-group";
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const DEEPSEEK_REL =
  "DeepSeek-V4.1-Flash-1017-GGUF-unsloth/2688c0c3/UD-IQ1_S/DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf";
const GLM_DIR_ALIAS = "glm-alias/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GLM_FILE_ALIAS = "aliases/glm.gguf";
const DS_DIR_ALIAS =
  "ds-alias/2688c0c3/UD-IQ1_S/DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf";

type ProfileSwitchInput = BuildProfileSwitchRequestInput & {
  catalogGroupOf?: (src: unknown) => string | undefined;
};

let root = "";
let realModels = "";
let savedCatalogFile: string | undefined;
let savedModelsDir: string | undefined;
let savedRuntimeDir: string | undefined;

interface RunManifestOptions {
  target: string;
  profiles?: string;
  labels?: Record<string, string>;
}

interface HostManifestOptions {
  rel: string;
  profiles?: string;
  labels?: Record<string, string>;
}

interface InputSpec {
  modelRuns?: readonly ModelRun[];
  modelHosts?: readonly ModelHostManifest[];
  observed?: Record<string, ObservedWorkloadState>;
  to?: string;
  groups?: BuildProfileSwitchRequestInput["groups"];
  catalogGroupOf?: (src: unknown) => string | undefined;
}

function runManifest(name: string, options: RunManifestOptions): ModelRun {
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      ...(options.labels === undefined ? {} : { labels: options.labels }),
      ...(options.profiles === undefined
        ? {}
        : { annotations: { [PROFILES_ANNOTATION]: options.profiles } }),
    },
    spec: {
      node: NODE,
      enabled: true,
      target: { kind: "rel", value: options.target },
    },
  });
}

function hostManifest(name: string, options: HostManifestOptions): ModelHostManifest {
  return ModelHostManifestSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: {
      name,
      ...(options.labels === undefined ? {} : { labels: options.labels }),
      ...(options.profiles === undefined
        ? {}
        : { annotations: { [PROFILES_ANNOTATION]: options.profiles } }),
    },
    spec: {
      engine: "omlx",
      node: NODE,
      enabled: true,
      binary: "/x/engine",
      endpoint: { host: "127.0.0.1", port: 8100 },
      hostedModels: [{ rel: options.rel }],
    },
  });
}

function input(spec: InputSpec): ProfileSwitchInput {
  return {
    node: NODE,
    to: spec.to ?? "code",
    nowMs: NOW_MS,
    budgetGiB: 64,
    modelRuns: spec.modelRuns ?? [],
    modelHosts: spec.modelHosts ?? [],
    observed: new Map(Object.entries(spec.observed ?? {})),
    memoryGiBOf: () => 10,
    ...(spec.groups === undefined ? {} : { groups: spec.groups }),
    ...(spec.catalogGroupOf === undefined ? {} : { catalogGroupOf: spec.catalogGroupOf }),
  };
}

function okRequest(result: ReturnType<typeof buildProfileSwitchRequest>): ProfileSwitchRequest {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected ok build result, got refusal ${result.reason}`);
  }
  return result.request;
}

function plannerWorkload(request: ProfileSwitchRequest, id: string): PlannerWorkload {
  const workload = request.workloads.find((wl) => wl.id === id);
  expect(workload).toBeDefined();
  if (workload === undefined) {
    throw new Error(`missing planner workload ${id}`);
  }
  return workload;
}

function restoreEnv(
  key: "LLAMA_CPP_MODELS" | "LOCAL_AI_CUSTOM_CATALOG_FILE" | "LOCAL_AI_RUNTIME_DIR",
  value: string | undefined,
): void {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    process.env[key] = value;
  }
}

function customCatalogRow(name: string, rel: string, meta?: string): string {
  const row = `${name}\t${name}\tcustom\tcustom\tcustom\t${rel}\tlocal/${name}\tgguf`;
  return meta === undefined ? row : `${row}\t${meta}`;
}

function writeCustomCatalog(rows: readonly string[]): void {
  const catalogFile = join(root, "custom-catalog.tsv");
  writeFileSync(catalogFile, `${rows.join("\n")}\n`);
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = catalogFile;
}

function writeEmptyFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

beforeEach(() => {
  savedCatalogFile = process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"];
  savedModelsDir = process.env["LLAMA_CPP_MODELS"];
  savedRuntimeDir = process.env["LOCAL_AI_RUNTIME_DIR"];
  root = mkdtempSync(join(tmpdir(), "llamactl-plan-catgroup-realpath-"));
  realModels = join(root, "real-models");
  process.env["LOCAL_AI_RUNTIME_DIR"] = root;
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(root, "missing-custom-catalog.tsv");

  const glmFile = join(realModels, GLM_REL);
  const deepseekFile = join(realModels, DEEPSEEK_REL);
  writeEmptyFile(glmFile);
  writeEmptyFile(deepseekFile);

  const models = join(root, "models");
  symlinkSync(realModels, models, "dir");
  process.env["LLAMA_CPP_MODELS"] = models;

  symlinkSync(join(realModels, "GLM-5.3-Flash-AJ-GGUF"), join(realModels, "glm-alias"), "dir");
  symlinkSync(
    join(realModels, "DeepSeek-V4.1-Flash-1017-GGUF-unsloth"),
    join(realModels, "ds-alias"),
    "dir",
  );
  const aliasDir = join(realModels, "aliases");
  mkdirSync(aliasDir, { recursive: true });
  symlinkSync(glmFile, join(aliasDir, "glm.gguf"), "file");
});

afterEach(() => {
  restoreEnv("LOCAL_AI_CUSTOM_CATALOG_FILE", savedCatalogFile);
  restoreEnv("LLAMA_CPP_MODELS", savedModelsDir);
  restoreEnv("LOCAL_AI_RUNTIME_DIR", savedRuntimeDir);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
    realModels = "";
  }
});

describe("profile switch catalog residency-group realpath rels", () => {
  test("R1: a directory-symlink ModelRun target inherits the canonical catalog group", () => {
    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("glm", { target: GLM_DIR_ALIAS }),
      }),
    ).toBe(GROUP);
  });

  test("R2: a file-symlink ModelRun target inherits the canonical catalog group", () => {
    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("glm", { target: GLM_FILE_ALIAS }),
      }),
    ).toBe(GROUP);
  });

  test("R3: a lexical escape whose real path re-enters the root inherits the catalog group", () => {
    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("glm", { target: `../real-models/${GLM_REL}` }),
      }),
    ).toBe(GROUP);
  });

  test("R4: a directory-symlink ModelHost hosted rel inherits the canonical catalog group", () => {
    expect(
      catalogResidencyGroupOf({
        kind: "ModelHost",
        manifest: hostManifest("ds", { rel: DS_DIR_ALIAS }),
      }),
    ).toBe(GROUP);
  });

  test("R5: realpath catalog group peers refuse ExclusiveGroupConflict when both occupy after the switch", () => {
    const glm = runManifest("glm", { target: GLM_DIR_ALIAS, profiles: "chat,code" });
    const deepseek = runManifest("deepseek", {
      target: DEEPSEEK_REL,
      profiles: "code",
    });
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [glm, deepseek],
        observed: { glm: "running", deepseek: "stopped" },
        to: "code",
      }),
    );

    const plan = planProfileSwitch(okRequest(built));
    expect(plan.ok).toBe(false);
    if (plan.ok) {
      throw new Error("expected refused plan");
    }
    expect(plan.reason).toBe("ExclusiveGroupConflict");
    expect(plan.workloads).toEqual(["deepseek", "glm"]);
  });

  test("R6: the residency-profiles readout inherits the group for a directory-symlink ModelHost rel", () => {
    const readout = buildResidencyProfiles({
      node: NODE,
      modelRuns: [],
      modelHosts: [hostManifest("ds", { rel: DS_DIR_ALIAS, profiles: "code" })],
    });

    const member = readout.profiles
      .flatMap((profile) => profile.workloads)
      .find((workload) => workload.workload === "ds");
    expect(member).toBeDefined();
    if (member === undefined) {
      throw new Error("missing residency-profiles member ds");
    }
    expect(member.group).toBe(GROUP);
  });

  test("G1: a real path escaping the real models root stays unmapped", () => {
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "x.gguf"), "");
    symlinkSync(outside, join(realModels, "out-link"), "dir");
    writeCustomCatalog([
      customCatalogRow("escape-real", "../outside/x.gguf", `{"residencyGroup":"${GROUP}"}`),
    ]);

    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("escape", { target: "out-link/x.gguf" }),
      }),
    ).toBeUndefined();
  });

  test("G2: a dangling symlink resolves to no catalog group", () => {
    symlinkSync(join(root, "nowhere"), join(realModels, "dangling"), "dir");

    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("dangling", { target: "dangling/x.gguf" }),
      }),
    ).toBeUndefined();
  });

  test("G3: an ungrouped lexical row keyed on the alias spelling decides before the realpath row", () => {
    writeCustomCatalog([customCatalogRow("raw-glm", GLM_FILE_ALIAS)]);

    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("glm", { target: GLM_FILE_ALIAS }),
      }),
    ).toBeUndefined();
  });

  test("G4: a padded residency-group label wins over an uncatalogued aliased rel", () => {
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [
          runManifest("x", {
            target: GLM_DIR_ALIAS,
            profiles: "chat",
            labels: { [GROUP_LABEL]: `  ${GROUP}  ` },
          }),
        ],
        observed: { x: "running" },
        to: "chat",
      }),
    );

    const request = okRequest(built);
    expect(plannerWorkload(request, "x").group).toBe(GROUP);
  });

  test("G5: a normalization-changing escape with no file on disk stays unmapped", () => {
    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("escape", { target: `sub/../../elsewhere/${GLM_REL}` }),
      }),
    ).toBeUndefined();
  });
});
