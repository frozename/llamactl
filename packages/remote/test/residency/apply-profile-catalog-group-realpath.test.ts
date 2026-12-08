/**
 * #517 — pins the profile-switch executor's groupOf (apply-profile's
 * residencyGroupOf → catalogResidencyGroupOf) for symlinked ModelRun targets
 * and ModelHost rels, mirroring the planner pins in
 * profile-request-catalog-group-realpath.test.ts. P1-P5 depend on the realpath
 * fallback in the group lookup, so they fail when that fallback is disabled;
 * G1-G5 pin behavior that must not change and stay green under that mutation.
 */
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { RESIDENCY_GROUPS, type ResidencyState } from "@llamactl/core/residency/lifecycle";
import { type OkPlan, planProfileSwitch } from "@llamactl/core/residency/planner";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type {
  ProfileSwitchExecutorDeps,
  ProfileSwitchStepOutcome,
} from "../../src/residency/profile-transition.js";

import {
  __setResidencyApplyProfileStepsForTests,
  applyResidencyProfile,
  RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
  type ResidencyApplyProfileResult,
} from "../../src/residency/apply-profile.js";
import {
  openResidencyOperationStore,
  type ResidencyLifecycleStore,
  type ResidencyOperationStore,
} from "../../src/residency/store.js";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "../../src/safe-fs.js";
import { parseModelHost, saveModelHost } from "../../src/workload/modelhost-store.js";
import { type ModelRun, ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

const NOW = 1_000_000_000;
const GROUP_LABEL = "llamactl.io/residency-group";
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
const GROUP = "z13-large-gpu";
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const DEEPSEEK_REL =
  "DeepSeek-V4.1-Flash-1017-GGUF-unsloth/2688c0c3/UD-IQ1_S/DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf";
const GLM_DIR_ALIAS = "glm-alias/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GLM_FILE_ALIAS = "aliases/glm.gguf";
const DS_DIR_ALIAS =
  "ds-alias/2688c0c3/UD-IQ1_S/DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf";
const UNCAT = "org/repo/run.gguf";

const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MODELS",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
] as const;

type Store = ResidencyOperationStore & ResidencyLifecycleStore;

let tmp = "";
let workloadsDir = "";
let storePath = "";
let fakeBinary = "";
let savedEnv: Record<string, string | undefined> = {};
let stepCalls: [string, string][] = [];

function runManifest(
  name: string,
  profiles: string,
  options: { label?: string | null; target: string },
): ModelRun {
  const label = options.label === undefined ? GROUP : options.label;
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      ...(label === null ? {} : { labels: { [GROUP_LABEL]: label } }),
      annotations: { [PROFILES_ANNOTATION]: profiles },
    },
    spec: {
      node: "local",
      enabled: true,
      target: { kind: "rel", value: options.target },
      resources: { expectedMemoryGiB: 10 },
    },
  });
}

function saveRun(
  name: string,
  profiles: string,
  options: { label?: string | null; target: string },
): void {
  saveWorkload(runManifest(name, profiles, options), workloadsDir);
}

function hostYaml(rel: string): string {
  return `
apiVersion: llamactl/v1
kind: ModelHost
metadata:
  name: code-b
  annotations:
    ${PROFILES_ANNOTATION}: code
spec:
  engine: omlx
  node: local
  enabled: true
  binary: ${fakeBinary}
  endpoint:
    host: 0.0.0.0
    port: 18120
  hostedModels:
    - rel: ${rel}
`;
}

function saveCodeBModelHost(rel: string): void {
  saveModelHost(parseModelHost(hostYaml(rel)), workloadsDir);
}

function customCatalogRow(name: string, rel: string, meta?: string): string {
  const row = `${name}\t${name}\tcustom\tcustom\tcustom\t${rel}\tlocal/${name}\tgguf`;
  return meta === undefined ? row : `${row}\t${meta}`;
}

function writeCustomCatalog(rows: readonly string[]): void {
  const catalogFile = join(tmp, "custom-catalog.tsv");
  writeFileSync(catalogFile, `${rows.join("\n")}\n`);
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = catalogFile;
}

function recordingSteps(): ProfileSwitchExecutorDeps {
  return {
    stop: (workload): Promise<ProfileSwitchStepOutcome> => {
      stepCalls.push(["stop", workload]);
      return Promise.resolve({ ok: true });
    },
    start: (workload): Promise<ProfileSwitchStepOutcome> => {
      stepCalls.push(["start", workload]);
      return Promise.resolve({ ok: true });
    },
  };
}

function seedPathTo(target: ResidencyState): ResidencyState[] {
  switch (target) {
    case "downloaded":
      return ["downloaded"];
    case "loading":
      return ["downloaded", "loading"];
    case "ready":
      return ["downloaded", "loading", "warming", "ready"];
    case "unavailable":
    case "warming":
    case "draining":
    case "unloading":
    case "failed":
      throw new Error(`no seed path to residency state ${target}`);
  }
}

// Walks `model` from its current row to `target` through legal edges under
// a fence claimed by the apply-profile owner, so the wet run's own claim
// does not report the seeded fence as a foreign owner.
function seed(model: string, target: ResidencyState, group?: string): void {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fenceToken = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    }).fenceToken;
    for (const to of seedPathTo(target)) {
      const result = store.transitionResidencyState({
        fenceToken,
        model,
        ...(group === undefined ? {} : { group }),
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

function withStore<T>(fn: (store: Store) => T): T {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

// The planner workloads deliberately carry no `group`: membership must come
// from the workload manifest and catalog through the live path's groupOf,
// not from plan input.
function planFor(): OkPlan {
  const plan = planProfileSwitch({
    node: "local",
    to: "code",
    budgetGiB: 1000,
    groups: RESIDENCY_GROUPS,
    workloads: [
      { id: "chat-a", profiles: ["chat"], state: "ready", expectedMemoryGiB: 10 },
      { id: "code-b", profiles: ["code"], state: "downloaded", expectedMemoryGiB: 10 },
    ],
    nowMs: NOW,
  });
  expect(plan.ok).toBe(true);
  if (!plan.ok) {
    throw new Error(`expected ok plan, got refusal ${plan.reason}: ${plan.detail}`);
  }
  return plan;
}

async function apply(
  plan: OkPlan,
  logs: string[],
  isProvenDown?: (model: string) => boolean,
): Promise<ResidencyApplyProfileResult> {
  return await applyResidencyProfile({
    plan,
    dryRun: false,
    storePath,
    workloadsDir,
    registry: null,
    log: (line) => logs.push(line),
    ...(isProvenDown === undefined ? {} : { isProvenDown }),
  });
}

function codeStartStep(
  result: ResidencyApplyProfileResult,
): ResidencyApplyProfileResult["steps"][number] | undefined {
  return result.steps.find((step) => step.action === "start" && step.workload === "code-b");
}

function writeEmptyFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

beforeEach(() => {
  setResidencyLeaseRegistry(null);
  tmp = mkdtempSync(join(tmpdir(), "llamactl-apply-catgroup-realpath-"));
  workloadsDir = join(tmp, "workloads");
  storePath = join(tmp, "residency", "operations.sqlite");
  const runtimeDir = join(tmp, "runtime");
  fakeBinary = join(tmp, "fake-omlx");
  savedEnv = {};
  for (const key of ROUTER_ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMACTL_RESIDENCY_STORE: storePath,
    LLAMACTL_NODE_NAME: "local",
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "missing-custom-catalog.tsv"),
  });
  stepCalls = [];
  writeFileSync(fakeBinary, "");

  const realModels = join(tmp, "real-models");
  writeEmptyFile(join(realModels, GLM_REL));
  writeEmptyFile(join(realModels, DEEPSEEK_REL));
  // The models root itself is a symlink, the alias spellings live under the
  // real root, and the file alias points at the canonical GLM shard.
  const models = join(tmp, "models");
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
  symlinkSync(join(realModels, GLM_REL), join(aliasDir, "glm.gguf"), "file");

  saveRun("chat-a", "chat", { label: null, target: UNCAT });
  __setResidencyApplyProfileStepsForTests(recordingSteps());
});

afterEach(() => {
  __setResidencyApplyProfileStepsForTests(null);
  setResidencyLeaseRegistry(null);
  for (const key of ROUTER_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  if (tmp !== "") {
    rmSync(tmp, { recursive: true, force: true });
    tmp = "";
  }
});

describe("applyResidencyProfile catalog residency-group realpath rels", () => {
  test("P1: a directory-symlink ModelRun target records the canonical catalog group", async () => {
    saveRun("code-b", "code", { label: null, target: GLM_DIR_ALIAS });
    const logs: string[] = [];

    const result = await apply(planFor(), logs);

    expect(result.ok).toBe(true);
    expect(stepCalls).toContainEqual(["start", "code-b"]);
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: GROUP,
    });
  });

  test("P2: a file-symlink ModelRun target records the canonical catalog group", async () => {
    saveRun("code-b", "code", { label: null, target: GLM_FILE_ALIAS });
    const logs: string[] = [];

    const result = await apply(planFor(), logs);

    expect(result.ok).toBe(true);
    expect(stepCalls).toContainEqual(["start", "code-b"]);
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: GROUP,
    });
  });

  test("P3: a directory-symlink ModelHost rel inherits the canonical catalog group for the exclusive gate", async () => {
    saveCodeBModelHost(DS_DIR_ALIAS);
    seed("deepseek-x", "ready", GROUP);
    const logs: string[] = [];

    const result = await apply(planFor(), logs, () => false);

    expect(result.ok).toBe(false);
    const step = codeStartStep(result);
    expect(step?.status).toBe("failed");
    expect(step?.detail ?? "").toContain("ExclusiveGroupOccupied");
    expect(step?.detail ?? "").toContain("deepseek-x");
    expect(stepCalls).not.toContainEqual(["start", "code-b"]);
    expect(withStore((store) => store.getResidencyState("deepseek-x")?.state)).toBe("ready");
  });

  test("P4: a directory-symlink ModelRun target inherits the canonical catalog group for the exclusive gate", async () => {
    saveRun("code-b", "code", { label: null, target: GLM_DIR_ALIAS });
    seed("deepseek-x", "ready", GROUP);
    const logs: string[] = [];

    const result = await apply(planFor(), logs, () => false);

    expect(result.ok).toBe(false);
    const step = codeStartStep(result);
    expect(step?.status).toBe("failed");
    expect(step?.detail ?? "").toContain("ExclusiveGroupOccupied");
    expect(step?.detail ?? "").toContain("deepseek-x");
    expect(stepCalls).not.toContainEqual(["start", "code-b"]);
    expect(withStore((store) => store.getResidencyState("deepseek-x")?.state)).toBe("ready");
  });

  test("P5: a lexical escape whose real path re-enters the models root records the canonical catalog group", async () => {
    saveRun("code-b", "code", { label: null, target: `../real-models/${GLM_REL}` });
    const logs: string[] = [];

    const result = await apply(planFor(), logs);

    expect(result.ok).toBe(true);
    expect(stepCalls).toContainEqual(["start", "code-b"]);
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: GROUP,
    });
  });

  test("G1: a real path escaping the real models root stays unmapped", async () => {
    const realModels = join(tmp, "real-models");
    const outside = join(tmp, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "x.gguf"), "");
    symlinkSync(outside, join(realModels, "out-link"), "dir");
    writeCustomCatalog([
      customCatalogRow("escape-real", "../outside/x.gguf", `{"residencyGroup":"${GROUP}"}`),
    ]);
    saveRun("code-b", "code", { label: null, target: "out-link/x.gguf" });
    seed("deepseek-x", "ready", GROUP);
    const logs: string[] = [];

    const result = await apply(planFor(), logs, () => false);

    expect(result.ok).toBe(true);
    expect(stepCalls).toContainEqual(["start", "code-b"]);
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: null,
    });
    expect(withStore((store) => store.getResidencyState("deepseek-x")?.state)).toBe("ready");
  });

  test("G2: a dangling symlink is a miss, never an error", async () => {
    const realModels = join(tmp, "real-models");
    symlinkSync(join(tmp, "nowhere"), join(realModels, "dangling"), "dir");
    saveRun("code-b", "code", { label: null, target: "dangling/x.gguf" });
    const logs: string[] = [];

    const result = await apply(planFor(), logs);

    expect(result.ok).toBe(true);
    expect(stepCalls).toContainEqual(["start", "code-b"]);
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: null,
    });
  });

  test("G3: an ungrouped lexical row keyed on the alias spelling decides before the realpath row", async () => {
    writeCustomCatalog([customCatalogRow("raw-glm", GLM_FILE_ALIAS)]);
    saveRun("code-b", "code", { label: null, target: GLM_FILE_ALIAS });
    const logs: string[] = [];

    const result = await apply(planFor(), logs);

    expect(result.ok).toBe(true);
    expect(stepCalls).toContainEqual(["start", "code-b"]);
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: null,
    });
  });

  test("G4: a padded residency-group label wins over an uncatalogued aliased rel", async () => {
    // The alias resolves to a real file no catalog row names, even after the
    // realpath fallback, so only the trimmed label can supply the group.
    const realModels = join(tmp, "real-models");
    writeEmptyFile(join(realModels, UNCAT));
    symlinkSync(join(realModels, "org"), join(realModels, "uncat-alias"), "dir");
    saveRun("code-b", "code", { label: `  ${GROUP}  `, target: "uncat-alias/repo/run.gguf" });
    const logs: string[] = [];

    const result = await apply(planFor(), logs);

    expect(result.ok).toBe(true);
    expect(stepCalls).toContainEqual(["start", "code-b"]);
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: GROUP,
    });
  });

  test("G5: a normalization-changing escape with no file on disk stays unmapped", async () => {
    saveRun("code-b", "code", { label: null, target: `sub/../../elsewhere/${GLM_REL}` });
    const logs: string[] = [];

    const result = await apply(planFor(), logs);

    expect(result.ok).toBe(true);
    expect(stepCalls).toContainEqual(["start", "code-b"]);
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: null,
    });
  });
});
