/**
 * #517 DF-03 amendment — RED pins for the profile-switch catalog
 * residency-group fallback. At 7578db14dabfa655490f9e3bea25370e90e3edcb:
 * CG1 and CG2 fail because request assembly uses only the workload label, so
 * cataloged unlabelled ModelRun/ModelHost workloads have no planner group;
 * CG3 and CG4 fail because those missing groups hide the exclusive-group and
 * protected-eviction refusals; CG5 fails because an injected catalog-group
 * resolver is not part of the input contract and is ignored; CG6 fails
 * because buildResidencyPlan does not wire catalog membership into the
 * request it assembles. PG1-PG4 are green pins: they pass at base and must
 * keep passing after the fallback lands. Every RED failure is an expect
 * assertion — the implementation modules already exist, imports are static,
 * and no case depends on a thrown exception.
 */
import type { PlannerWorkload, ProfileSwitchRequest } from "@llamactl/core/residency/planner";

import { catalog } from "@llamactl/core";
import { RESIDENCY_GROUPS } from "@llamactl/core/residency/lifecycle";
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

import { buildProfileSwitchRequest } from "../../src/residency/coordinator.js";
import { buildResidencyPlan } from "../../src/residency/procedures.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";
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
const UNCAT = "org/repo/run.gguf";

type ProfileSwitchInput = BuildProfileSwitchRequestInput & {
  catalogGroupOf?: (src: unknown) => string | undefined;
};

let root = "";
let savedCatalogFile: string | undefined;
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
  key: "LOCAL_AI_CUSTOM_CATALOG_FILE" | "LOCAL_AI_RUNTIME_DIR",
  value: string | undefined,
): void {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    process.env[key] = value;
  }
}

beforeEach(() => {
  savedCatalogFile = process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"];
  savedRuntimeDir = process.env["LOCAL_AI_RUNTIME_DIR"];
  root = mkdtempSync(join(tmpdir(), "llamactl-plan-catgroup-"));
  process.env["LOCAL_AI_RUNTIME_DIR"] = root;
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(root, "missing-custom-catalog.tsv");
});

afterEach(() => {
  restoreEnv("LOCAL_AI_CUSTOM_CATALOG_FILE", savedCatalogFile);
  restoreEnv("LOCAL_AI_RUNTIME_DIR", savedRuntimeDir);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("profile switch catalog residency-group fallback", () => {
  test("catalog sanity: the GLM and DeepSeek builtin rows declare the z13 group", () => {
    expect(catalog.findByRel(GLM_REL)?.residencyGroup).toBe(GROUP);
    expect(catalog.findByRel(DEEPSEEK_REL)?.residencyGroup).toBe(GROUP);
  });

  test("CG1: an unlabelled cataloged ModelRun inherits the catalog residency group", () => {
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [runManifest("glm", { target: GLM_REL, profiles: "chat" })],
        observed: { glm: "running" },
        to: "chat",
      }),
    );

    const request = okRequest(built);
    expect(plannerWorkload(request, "glm").group).toBe(GROUP);
  });

  test("CG2: an unlabelled cataloged ModelHost inherits the catalog residency group", () => {
    const built = buildProfileSwitchRequest(
      input({
        modelHosts: [hostManifest("ds", { rel: DEEPSEEK_REL, profiles: "code" })],
        observed: { ds: "stopped" },
        to: "code",
      }),
    );

    const request = okRequest(built);
    expect(plannerWorkload(request, "ds").group).toBe(GROUP);
  });

  test("CG3: cataloged group peers refuse ExclusiveGroupConflict when both occupy after the switch", () => {
    const glm = runManifest("glm", { target: GLM_REL, profiles: "chat,code" });
    const deepseek = runManifest("deepseek", { target: DEEPSEEK_REL, profiles: "code" });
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

  test("CG4: a protected cataloged group member refuses ProtectedEviction", () => {
    const glmHost = hostManifest("glm-host", { rel: GLM_REL });
    const deepseek = runManifest("deepseek", { target: DEEPSEEK_REL, profiles: "code" });
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [deepseek],
        modelHosts: [glmHost],
        observed: { "glm-host": "running", deepseek: "stopped" },
        to: "code",
      }),
    );

    const plan = planProfileSwitch(okRequest(built));
    expect(plan.ok).toBe(false);
    if (plan.ok) {
      throw new Error("expected refused plan");
    }
    expect(plan.reason).toBe("ProtectedEviction");
    expect(plan.workloads).toEqual(["deepseek", "glm-host"]);
  });

  test("CG5: an injected catalog-group resolver is honoured", () => {
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [runManifest("x", { target: UNCAT, profiles: "chat" })],
        observed: { x: "running" },
        to: "chat",
        catalogGroupOf: () => GROUP,
      }),
    );

    const request = okRequest(built);
    expect(plannerWorkload(request, "x").group).toBe(GROUP);
  });

  test("CG6: buildResidencyPlan wires cataloged groups into the planner", () => {
    const glm = runManifest("glm", { target: GLM_REL, profiles: "chat,code" });
    const deepseek = runManifest("deepseek", { target: DEEPSEEK_REL, profiles: "code" });
    const plan = buildResidencyPlan({
      node: NODE,
      to: "code",
      from: "chat",
      nowMs: NOW_MS,
      servingNode: NODE,
      budgetGiB: 64,
      budgetSource: "noderun",
      modelRuns: [glm, deepseek],
      modelHosts: [],
      observed: new Map([
        ["glm", "running"],
        ["deepseek", "stopped"],
      ]),
      memoryGiB: new Map([
        ["glm", 10],
        ["deepseek", 10],
      ]),
      store: { path: join(root, "ops.sqlite"), present: false },
    });

    expect(plan.ok).toBe(false);
    if (plan.ok) {
      throw new Error("expected refused plan");
    }
    expect(plan.reason).toBe("ExclusiveGroupConflict");
  });

  test("PG1: an explicit residency-group label wins over the catalog row", () => {
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [
          runManifest("glm", {
            target: GLM_REL,
            profiles: "chat",
            labels: { [GROUP_LABEL]: "other-group" },
          }),
        ],
        observed: { glm: "running" },
        to: "chat",
        groups: [...RESIDENCY_GROUPS, { name: "other-group", exclusive: true }],
      }),
    );

    const request = okRequest(built);
    expect(plannerWorkload(request, "glm").group).toBe("other-group");
  });

  test("PG2: an uncatalogued unlabelled rel stays group-less and plans normally", () => {
    const a = runManifest("a", { target: UNCAT, profiles: "chat,code" });
    const b = runManifest("b", { target: UNCAT, profiles: "code" });
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [a, b],
        observed: { a: "running", b: "stopped" },
        to: "code",
      }),
    );

    const request = okRequest(built);
    expect(plannerWorkload(request, "a").group).toBeUndefined();
    const plan = planProfileSwitch(request);
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      throw new Error(`expected ok plan, got refusal ${plan.reason}`);
    }
    expect(plan.replacements).toEqual(["b"]);
  });

  test("PG3: a catalog member swap still plans when the incumbent leaves the group", () => {
    const glm = runManifest("glm", { target: GLM_REL, profiles: "chat" });
    const deepseek = runManifest("deepseek", { target: DEEPSEEK_REL, profiles: "code" });
    const built = buildProfileSwitchRequest(
      input({
        modelRuns: [glm, deepseek],
        observed: { glm: "running", deepseek: "stopped" },
        to: "code",
      }),
    );

    const plan = planProfileSwitch(okRequest(built));
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      throw new Error(`expected ok plan, got refusal ${plan.reason}`);
    }
    expect(plan.victims).toEqual(["glm"]);
    expect(plan.replacements).toEqual(["deepseek"]);
  });

  test("PG4: a throwing injected resolver falls back to no group without failing the build", () => {
    let built: ReturnType<typeof buildProfileSwitchRequest> | undefined;
    expect(() => {
      built = buildProfileSwitchRequest(
        input({
          modelRuns: [runManifest("x", { target: UNCAT, profiles: "chat" })],
          observed: { x: "running" },
          to: "chat",
          catalogGroupOf: () => {
            throw new Error("boom");
          },
        }),
      );
    }).not.toThrow();

    expect(built).toBeDefined();
    if (built === undefined) {
      throw new Error("expected a build result");
    }
    const request = okRequest(built);
    expect(plannerWorkload(request, "x").group).toBeUndefined();
  });
});
