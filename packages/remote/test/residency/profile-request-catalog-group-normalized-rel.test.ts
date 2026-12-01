/**
 * Part of #517
 *
 * RED at 373f31b7531c01dae99f822d2708eeda0a5371d0:
 * - N1: a leading-dot ModelRun target does not inherit the canonical catalog group.
 * - N2: a repeated-separator ModelRun target does not inherit the canonical catalog group.
 * - N3: an interior-dot-dot ModelHost rel does not inherit the canonical catalog group.
 * - N4: normalized peers miss ExclusiveGroupConflict because both groups are absent.
 * - N5: the residency-profiles readout is group-less for a dot-spelled ModelHost rel.
 * - N6: catalogResidencyGroupOf misses a leading-dot ModelRun target.
 * - N7: an ungrouped custom row keyed on the raw spelling shadows the canonical builtin row.
 * Green guards:
 * - G1: a dot-dot spelling that escapes the models root stays unmapped.
 * - G2: a grouped custom row keyed on the raw spelling still resolves through raw fallback.
 * - G3: a padded residency-group label wins over an uncatalogued dot-spelled rel.
 * - G4: the canonical spelling still resolves the catalog group.
 * - G5: a grouped custom row keyed on the escaped canonical form never matches a
 *   spelling that escapes the models root (pins the root-escape guard).
 * - G6: the first candidate with a row decides: an ungrouped canonical row beats a
 *   grouped raw-spelling row, the same rule as router.ts directResidencyGroup.
 *
 * Every RED failure is an expect assertion: imports are static, the implementation
 * modules already exist, and no case depends on a thrown exception.
 */
import type { PlannerWorkload, ProfileSwitchRequest } from "@llamactl/core/residency/planner";

import { planProfileSwitch } from "@llamactl/core/residency/planner";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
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
const DOT_GLM = `./${GLM_REL}`;
const DOUBLE_GLM = GLM_REL.replace("/", "//");
const DOTDOT_DS = DEEPSEEK_REL.replace("/", "/x/../");

type ProfileSwitchInput = BuildProfileSwitchRequestInput & {
  catalogGroupOf?: (src: unknown) => string | undefined;
};

let root = "";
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

beforeEach(() => {
  savedCatalogFile = process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"];
  savedModelsDir = process.env["LLAMA_CPP_MODELS"];
  savedRuntimeDir = process.env["LOCAL_AI_RUNTIME_DIR"];
  root = mkdtempSync(join(tmpdir(), "llamactl-plan-catgroup-normalized-rel-"));
  process.env["LOCAL_AI_RUNTIME_DIR"] = root;
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(root, "missing-custom-catalog.tsv");
  process.env["LLAMA_CPP_MODELS"] = join(root, "models");
});

afterEach(() => {
  restoreEnv("LOCAL_AI_CUSTOM_CATALOG_FILE", savedCatalogFile);
  restoreEnv("LLAMA_CPP_MODELS", savedModelsDir);
  restoreEnv("LOCAL_AI_RUNTIME_DIR", savedRuntimeDir);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("profile switch catalog residency-group normalized rels", () => {
  test("N1: a leading-dot ModelRun target inherits the canonical catalog group", () => {
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [runManifest("glm", { target: DOT_GLM, profiles: "chat" })],
        observed: { glm: "running" },
        to: "chat",
      }),
    );

    const request = okRequest(built);
    expect(plannerWorkload(request, "glm").group).toBe(GROUP);
  });

  test("N2: a repeated-separator ModelRun target inherits the canonical catalog group", () => {
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [runManifest("glm", { target: DOUBLE_GLM, profiles: "chat" })],
        observed: { glm: "running" },
        to: "chat",
      }),
    );

    const request = okRequest(built);
    expect(plannerWorkload(request, "glm").group).toBe(GROUP);
  });

  test("N3: an interior-dot-dot ModelHost rel inherits the canonical catalog group", () => {
    const built = buildProfileSwitchRequest(
      input({
        modelHosts: [hostManifest("ds", { rel: DOTDOT_DS, profiles: "code" })],
        observed: { ds: "stopped" },
        to: "code",
      }),
    );

    const request = okRequest(built);
    expect(plannerWorkload(request, "ds").group).toBe(GROUP);
  });

  test("N4: normalized catalog group peers refuse ExclusiveGroupConflict when both occupy after the switch", () => {
    const glm = runManifest("glm", { target: DOT_GLM, profiles: "chat,code" });
    const deepseek = runManifest("deepseek", {
      target: `./${DEEPSEEK_REL}`,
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

  test("N5: the residency-profiles readout inherits the group for a dot-spelled ModelHost rel", () => {
    const readout = buildResidencyProfiles({
      node: NODE,
      modelRuns: [],
      modelHosts: [hostManifest("ds", { rel: `./${DEEPSEEK_REL}`, profiles: "code" })],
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

  test("N6: catalogResidencyGroupOf resolves a leading-dot ModelRun target", () => {
    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("glm", { target: DOT_GLM }),
      }),
    ).toBe(GROUP);
  });

  test("N7: the canonical builtin row wins over an ungrouped custom row keyed on the raw spelling", () => {
    writeCustomCatalog([customCatalogRow("raw-glm", DOT_GLM)]);

    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("glm", { target: DOT_GLM }),
      }),
    ).toBe(GROUP);
  });

  test("G1: a dot-dot spelling that escapes the models root stays unmapped", () => {
    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("escape", { target: `sub/../../elsewhere/${GLM_REL}` }),
      }),
    ).toBeUndefined();
  });

  test("G2: a grouped custom row keyed on the raw spelling resolves through the raw fallback", () => {
    const rel = "./custom/x.gguf";
    writeCustomCatalog([customCatalogRow("raw-custom", rel, `{"residencyGroup":"${GROUP}"}`)]);

    expect(
      catalogResidencyGroupOf({
        kind: "ModelHost",
        manifest: hostManifest("custom", { rel }),
      }),
    ).toBe(GROUP);
  });

  test("G3: a padded residency-group label wins over an uncatalogued dot-spelled rel", () => {
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [
          runManifest("x", {
            target: "./org/repo/x.gguf",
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

  test("G5: a grouped custom row keyed on the escaped canonical form never matches an escaping spelling", () => {
    writeCustomCatalog([
      customCatalogRow("escaped-x", "../x.gguf", `{"residencyGroup":"${GROUP}"}`),
    ]);

    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("escape", { target: "a/../../x.gguf" }),
      }),
    ).toBeUndefined();
  });

  test("G6: an ungrouped canonical row decides over a grouped raw-spelling row", () => {
    const canonical = "custom/y.gguf";
    const raw = `./${canonical}`;
    writeCustomCatalog([
      customCatalogRow("canon-y", canonical),
      customCatalogRow("raw-y", raw, `{"residencyGroup":"${GROUP}"}`),
    ]);

    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("y", { target: raw }),
      }),
    ).toBeUndefined();
  });

  test("G4: the canonical spelling resolves the catalog group", () => {
    expect(
      catalogResidencyGroupOf({
        kind: "ModelRun",
        manifest: runManifest("glm", { target: GLM_REL }),
      }),
    ).toBe(GROUP);
  });
});
