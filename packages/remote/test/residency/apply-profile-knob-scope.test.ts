// Part of #519
import { createResidencyLeases, setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResidencyPlan } from "../../src/residency/procedures.js";
import type {
  ProfileSwitchExecutorDeps,
  ProfileSwitchStepOutcome,
} from "../../src/residency/profile-transition.js";

import {
  __setResidencyApplyProfileStepsForTests,
  applyResidencyProfile,
  type ResidencyApplyProfileResult,
} from "../../src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../src/residency/store.js";
import { router } from "../../src/router.js";
import { existsSync, mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { type NodeRun, nodeRunKnobScopeMismatch } from "../../src/workload/noderun-schema.js";
import { saveNodeRun } from "../../src/workload/noderun-store.js";
import { type ModelRun, ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

type RefusedResidencyPlan = Extract<ResidencyPlan, { ok: false }>;
type OkResidencyPlan = Extract<ResidencyPlan, { ok: true }>;
type WarningFields = {
  knobScopeWarnings?: string[];
  inertKnobWarnings?: string[];
};

const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
] as const;

const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";

function buildScopeWarning(): string {
  const warning = nodeRunKnobScopeMismatch({
    metadata: { name: "local" },
    spec: {
      node: "other",
      budget: { memoryGiB: 24 },
      residency: { minResidencySeconds: 0 },
    },
  });
  if (warning === null) throw new Error("test fixture must be knob-scope mismatched");
  return warning;
}

const S = buildScopeWarning();
const I = "inert knob warning fixture";

let tmp = "";
let workloadsDir = "";
let storePath = "";
let savedEnv: Record<string, string | undefined> = {};
let stepCalls: [string, string][] = [];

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

function knobScopeWarningsOf(result: ResidencyApplyProfileResult): string[] | undefined {
  return (result as { knobScopeWarnings?: string[] }).knobScopeWarnings;
}

function refusedPlan(warnings: WarningFields = {}): RefusedResidencyPlan {
  return {
    ok: false,
    reason: "Cooldown",
    detail: "residency plan refused: Cooldown",
    workloads: ["a"],
    retryAfterMs: 5_000,
    steps: [],
    budget: { memoryGiB: 24, source: "noderun" },
    ...(warnings.knobScopeWarnings === undefined
      ? {}
      : { knobScopeWarnings: warnings.knobScopeWarnings }),
    ...(warnings.inertKnobWarnings === undefined
      ? {}
      : { inertKnobWarnings: warnings.inertKnobWarnings }),
  };
}

function okPlan(warnings: WarningFields = {}): OkResidencyPlan {
  return {
    ok: true,
    noop: true,
    node: "local",
    from: "chat",
    to: "code",
    victims: [],
    replacements: [],
    retained: [],
    protected: [],
    skipped: [],
    beforeGiB: 0,
    afterGiB: 0,
    peakGiB: 0,
    budgetGiB: 24,
    steps: [],
    deadlineMs: 60_000,
    budget: { memoryGiB: 24, source: "noderun" },
    ...(warnings.knobScopeWarnings === undefined
      ? {}
      : { knobScopeWarnings: warnings.knobScopeWarnings }),
    ...(warnings.inertKnobWarnings === undefined
      ? {}
      : { inertKnobWarnings: warnings.inertKnobWarnings }),
  };
}

async function applyPlan(
  plan: ResidencyPlan,
  dryRun: boolean,
): Promise<ResidencyApplyProfileResult> {
  return await applyResidencyProfile({
    plan,
    dryRun,
    fenceIdentity: { ownerId: "knob-scope-test", incarnation: "i1" },
    storePath,
    workloadsDir,
    registry: null,
    node: "local",
    to: "code",
    from: "chat",
  });
}

function runManifest(
  name: string,
  options: {
    profiles?: string;
    phase?: "Pending" | "Running" | "Failed" | "Stopped";
    expectedMemoryGiB?: number;
  } = {},
): ModelRun {
  const annotations =
    options.profiles === undefined ? undefined : { [PROFILES_ANNOTATION]: options.profiles };
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      ...(annotations === undefined ? {} : { annotations }),
    },
    spec: {
      node: "local",
      enabled: true,
      target: { kind: "rel", value: "org/repo/run.gguf" },
      ...(options.expectedMemoryGiB === undefined
        ? {}
        : { resources: { expectedMemoryGiB: options.expectedMemoryGiB } }),
    },
    ...(options.phase === undefined
      ? {}
      : {
          status: {
            phase: options.phase,
            lastTransitionTime: "2026-01-01T00:00:00.000Z",
          },
        }),
  });
}

function misScopedNodeRunManifest(): NodeRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name: "local", labels: {} },
    spec: {
      node: "other",
      budget: { memoryGiB: 24 },
      residency: { minResidencySeconds: 0 },
      infra: [],
    },
  };
}

function seedRouterFixtureResidency(manifest: NodeRun): void {
  saveWorkload(
    runManifest("chat-a", { profiles: "chat", phase: "Running", expectedMemoryGiB: 10 }),
    workloadsDir,
  );
  saveWorkload(
    runManifest("code-b", { profiles: "code", phase: "Stopped", expectedMemoryGiB: 12 }),
    workloadsDir,
  );
  saveNodeRun(manifest, workloadsDir);
}

beforeEach(() => {
  setResidencyLeaseRegistry(null);
  tmp = mkdtempSync(join(tmpdir(), "llamactl-apply-knob-scope-"));
  workloadsDir = join(tmp, "missing-workloads");
  storePath = join(tmp, "missing-residency", "operations.sqlite");
  savedEnv = {};
  for (const key of ROUTER_ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: storePath,
  });
  Reflect.deleteProperty(process.env, "LLAMACTL_NODE_NAME");
  stepCalls = [];
  __setResidencyApplyProfileStepsForTests(recordingSteps());
});

afterEach(() => {
  __setResidencyApplyProfileStepsForTests(null);
  setResidencyLeaseRegistry(null);
  rmSync(tmp, { recursive: true, force: true });
  for (const key of ROUTER_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  tmp = "";
  workloadsDir = "";
  storePath = "";
});

describe("applyResidencyProfile knobScopeWarnings (#519)", () => {
  test("S1: a Cooldown planner refusal keeps the warning for dry and wet calls", async () => {
    for (const dryRun of [true, false]) {
      const result = await applyPlan(refusedPlan({ knobScopeWarnings: [S] }), dryRun);

      expect(result.outcome).toBe("refused");
      expect(result.dryRun).toBe(dryRun);
      expect(result.refusal).toEqual({
        reason: "Cooldown",
        detail: "residency plan refused: Cooldown",
        retryAfterMs: 5_000,
        workloads: ["a"],
      });
      expect(knobScopeWarningsOf(result)).toEqual([S]);
    }
    expect(existsSync(storePath)).toBe(false);
  });

  test("S2: a dry-run ok plan keeps the warning", async () => {
    const result = await applyPlan(okPlan({ knobScopeWarnings: [S] }), true);

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(knobScopeWarningsOf(result)).toEqual([S]);
  });

  test("S3: a wet ok noop plan keeps the warning without running steps", async () => {
    const result = await applyPlan(okPlan({ knobScopeWarnings: [S] }), false);

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(stepCalls).toEqual([]);
    expect(knobScopeWarningsOf(result)).toEqual([S]);
  });

  test("S4: a post-plan DesiredStateChanged refusal keeps the warning", async () => {
    const result = await applyResidencyProfile({
      plan: okPlan({ knobScopeWarnings: [S] }),
      dryRun: false,
      fenceIdentity: { ownerId: "knob-scope-test", incarnation: "i1" },
      storePath,
      workloadsDir,
      registry: null,
      desired: {
        node: "other-node",
        budget: undefined,
        residency: undefined,
        modelRuns: [],
        modelHosts: [],
      },
    });

    expect(result.outcome).toBe("refused");
    expect(result.refusal?.reason).toBe("DesiredStateChanged");
    expect(knobScopeWarningsOf(result)).toEqual([S]);
    expect(existsSync(storePath)).toBe(false);
    expect(stepCalls).toEqual([]);
  });

  test("S5: a post-plan ManagedProfilePreflight refusal keeps the warning", async () => {
    const result = await applyResidencyProfile({
      plan: okPlan({ knobScopeWarnings: [S] }),
      dryRun: false,
      fenceIdentity: { ownerId: "knob-scope-test", incarnation: "i1" },
      storePath,
      workloadsDir,
      registry: null,
      managedLaunchAdmission: {
        run: () => Promise.resolve({ ran: false, detail: "unused" }),
      },
    });

    expect(result.outcome).toBe("refused");
    expect(result.refusal).toEqual({
      reason: "ManagedProfilePreflight",
      detail: "managed profiles require a target lease registry",
    });
    expect(knobScopeWarningsOf(result)).toEqual([S]);
    expect(existsSync(storePath)).toBe(false);
    expect(stepCalls).toEqual([]);
  });

  test("S5b: a managed wet ok noop plan keeps both warnings on success", async () => {
    const managedStorePath = join(tmp, "managed-operations.sqlite");
    openResidencyOperationStore({ path: managedStorePath }).close();
    const plan = okPlan({ knobScopeWarnings: [S], inertKnobWarnings: [I] });
    let launched = false;

    const result = await applyResidencyProfile({
      plan,
      dryRun: false,
      fenceIdentity: { ownerId: "knob-scope-test", incarnation: "i1" },
      storePath: managedStorePath,
      workloadsDir,
      registry: createResidencyLeases(),
      expectedManagedProfileOperationId: null,
      managedLaunchAdmission: {
        preflightProfile: () => undefined,
        run: () => {
          launched = true;
          return Promise.resolve({ ran: false, detail: "fixture launch must not run" });
        },
      },
    });

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(result.outcome).toBe("noop");
    expect(launched).toBe(false);
    expect(stepCalls).toEqual([]);
    expect(knobScopeWarningsOf(result)).toEqual([S]);
    expect(result.inertKnobWarnings).toEqual([I]);

    knobScopeWarningsOf(result)?.push("mutated");
    result.inertKnobWarnings?.push("mutated");
    expect(plan.knobScopeWarnings).toEqual([S]);
    expect(plan.inertKnobWarnings).toEqual([I]);
  });

  test("S6: the router reports a persisted mis-scoped NodeRun", async () => {
    const manifest = misScopedNodeRunManifest();
    const warning = nodeRunKnobScopeMismatch(manifest);
    if (warning === null) throw new Error("test fixture must be knob-scope mismatched");
    seedRouterFixtureResidency(manifest);

    const result = await router.createCaller({}).residencyApplyProfile({
      node: "local",
      to: "code",
    });

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(knobScopeWarningsOf(result)).toEqual([warning]);
  });

  test("S7: knob-scope warnings precede inert-knob warnings", async () => {
    const result = await applyPlan(
      okPlan({ knobScopeWarnings: [S], inertKnobWarnings: [I] }),
      true,
    );
    const keys = Object.keys(result);

    expect(result.ok).toBe(true);
    expect(knobScopeWarningsOf(result)).toEqual([S]);
    expect(result.inertKnobWarnings).toEqual([I]);
    expect(keys.indexOf("knobScopeWarnings")).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf("knobScopeWarnings")).toBeLessThan(keys.indexOf("inertKnobWarnings"));
  });

  test("G1: plans without the field produce no knobScopeWarnings key", async () => {
    const refused = await applyPlan(refusedPlan(), true);
    const ok = await applyPlan(okPlan(), true);

    for (const result of [refused, ok]) {
      expect("knobScopeWarnings" in result).toBe(false);
    }
  });

  test("G2: an empty warning list produces no key for refused and ok results", async () => {
    const refused = await applyPlan(refusedPlan({ knobScopeWarnings: [] }), true);
    const okDry = await applyPlan(okPlan({ knobScopeWarnings: [] }), true);
    const okWet = await applyPlan(okPlan({ knobScopeWarnings: [] }), false);

    expect(refused.outcome).toBe("refused");
    expect(okDry.ok).toBe(true);
    expect(okWet.ok).toBe(true);
    for (const result of [refused, okDry, okWet]) {
      expect("knobScopeWarnings" in result).toBe(false);
    }
  });

  test("G3: a pre-plan NotServingNode refusal carries no knobScopeWarnings key", async () => {
    seedRouterFixtureResidency(misScopedNodeRunManifest());

    const result = await router.createCaller({}).residencyApplyProfile({
      node: "local",
      to: "code",
      dryRun: false,
      confirm: true,
    });

    expect(result.outcome).toBe("refused");
    expect(result.refusal?.reason).toBe("NotServingNode");
    expect("knobScopeWarnings" in result).toBe(false);
  });
});
