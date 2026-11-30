import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
/**
 * #517 — RED tests for the apply-profile catalog-group fallback: an
 * unlabelled ModelRun replacement derives its lifecycle group from the catalog
 * row of its target rel, and an unlabelled ModelHost replacement derives it
 * from its first hosted rel. A manifest label still wins, an uncatalogued rel
 * stays group-less, and the stop side never picks up the catalog fallback.
 * At base apply-profile's groupOf is label-only, so PC1-PC4 fail BY
 * ASSERTION while PG1-PG3 pin the behavior that must not change.
 */
import {
  RESIDENCY_GROUPS,
  type ResidencyGroupDeclaration,
  type ResidencyState,
} from "@llamactl/core/residency/lifecycle";
import {
  type OkPlan,
  type PlannerWorkload,
  planProfileSwitch,
} from "@llamactl/core/residency/planner";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { parseModelHost, saveModelHost } from "../../src/workload/modelhost-store.js";
import { type ModelRun, ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

const NOW = 1_000_000_000;
const GROUP_LABEL = "llamactl.io/residency-group";
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
const GROUP = "z13-large-gpu";
const OTHER_GROUP = "other-group";
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const CATALOG_RELS = [GLM_REL, `./${GLM_REL}`] as const;
const UNCAT = "org/repo/run.gguf";

const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MODELS",
] as const;

type Store = ResidencyOperationStore & ResidencyLifecycleStore;

let tmp = "";
let workloadsDir = "";
let storePath = "";
let runtimeDir = "";
let fakeBinary = "";
let savedEnv: Record<string, string | undefined> = {};
let stepCalls: [string, string][] = [];

function runManifest(
  name: string,
  profiles: string,
  options: { group?: string | null; target: string },
): ModelRun {
  const group = options.group === undefined ? GROUP : options.group;
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      ...(group === null ? {} : { labels: { [GROUP_LABEL]: group } }),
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
  options: { group?: string | null; target: string },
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

function saveCodeBModelHost(rel = GLM_REL): void {
  saveModelHost(parseModelHost(hostYaml(rel)), workloadsDir);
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
function planFor(extra: PlannerWorkload[] = []): OkPlan {
  const plan = planProfileSwitch({
    node: "local",
    to: "code",
    budgetGiB: 1000,
    groups: RESIDENCY_GROUPS,
    workloads: [
      { id: "chat-a", profiles: ["chat"], state: "ready", expectedMemoryGiB: 10 },
      { id: "code-b", profiles: ["code"], state: "downloaded", expectedMemoryGiB: 10 },
      ...extra,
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

beforeEach(() => {
  setResidencyLeaseRegistry(null);
  tmp = mkdtempSync(join(tmpdir(), "llamactl-apply-catalog-group-"));
  workloadsDir = join(tmp, "workloads");
  storePath = join(tmp, "residency", "operations.sqlite");
  runtimeDir = join(tmp, "runtime");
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
    LLAMA_CPP_MODELS: join(tmp, "models"),
  });
  stepCalls = [];
  writeFileSync(fakeBinary, "");
  saveRun("chat-a", "chat", { group: null, target: UNCAT });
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

describe("applyResidencyProfile catalog residency-group fallback", () => {
  test.each(CATALOG_RELS)(
    "PC1: an unlabelled ModelRun targeting %s refuses while its group peer is unproven",
    async (target) => {
      saveRun("code-b", "code", { group: null, target });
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
    },
  );

  test.each(CATALOG_RELS)(
    "PC2: an unlabelled ModelRun targeting %s records the catalog group",
    async (target) => {
      saveRun("code-b", "code", { group: null, target });
      const logs: string[] = [];

      const result = await apply(planFor(), logs);

      expect(result.ok).toBe(true);
      expect(stepCalls).toContainEqual(["start", "code-b"]);
      expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
        state: "ready",
        group: GROUP,
      });
    },
  );

  test("PC3: a proven-down peer is reconciled before the catalog-grouped replacement starts", async () => {
    saveRun("code-b", "code", { group: null, target: GLM_REL });
    seed("deepseek-x", "ready", GROUP);
    const logs: string[] = [];

    const result = await apply(planFor(), logs, () => true);

    expect(result.ok).toBe(true);
    expect(withStore((store) => store.getResidencyState("deepseek-x")?.state)).toBe("downloaded");
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: GROUP,
    });
  });

  test.each(CATALOG_RELS)(
    "PC4: an unlabelled ModelHost hosting %s refuses while its group peer is unproven",
    async (rel) => {
      saveCodeBModelHost(rel);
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
    },
  );

  test("PG1: an uncatalogued ModelRun target stays group-less", async () => {
    saveRun("code-b", "code", { group: null, target: UNCAT });
    seed("deepseek-x", "ready", GROUP);
    const logs: string[] = [];

    const result = await apply(planFor(), logs, () => false);

    expect(result.ok).toBe(true);
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: null,
    });
  });

  test("PG2: a residency-group label still applies ahead of the catalog", async () => {
    saveRun("code-b", "code", { group: GROUP, target: UNCAT });
    const logs: string[] = [];

    const result = await apply(planFor(), logs);

    expect(result.ok).toBe(true);
    expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
      state: "ready",
      group: GROUP,
    });
  });

  test("PG4: a residency-group label wins over the catalog group of a cataloged target", async () => {
    // Declare the label's group for this case only: an undeclared group is
    // refused UnknownGroup, which would mask whether the label or the catalog
    // row supplied membership.
    const declared = RESIDENCY_GROUPS as ResidencyGroupDeclaration[];
    declared.push({ name: OTHER_GROUP, exclusive: true });
    try {
      saveRun("code-b", "code", { group: OTHER_GROUP, target: GLM_REL });
      seed("deepseek-x", "ready", GROUP);
      const logs: string[] = [];

      const result = await apply(planFor(), logs, () => false);

      expect(result.ok).toBe(true);
      expect(codeStartStep(result)?.status).toBe("ok");
      expect(stepCalls).toContainEqual(["start", "code-b"]);
      expect(withStore((store) => store.getResidencyState("code-b"))).toMatchObject({
        state: "ready",
        group: OTHER_GROUP,
      });
      expect(withStore((store) => store.getResidencyState("deepseek-x"))).toMatchObject({
        state: "ready",
        group: GROUP,
      });
    } finally {
      declared.splice(
        declared.findIndex((group) => group.name === OTHER_GROUP),
        1,
      );
    }
  });

  test("PG3: the stop walk never picks up the victim target's catalog group", async () => {
    saveRun("chat-a", "chat", { group: null, target: GLM_REL });
    saveRun("code-b", "code", { group: null, target: UNCAT });
    seed("chat-a", "ready");
    const logs: string[] = [];

    const result = await apply(planFor(), logs);

    expect(result.ok).toBe(true);
    expect(withStore((store) => store.getResidencyState("chat-a"))).toMatchObject({
      state: "downloaded",
      group: null,
    });
  });
});
