// Part of #519
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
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
import { router } from "../../src/router.js";
import { existsSync, mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { type NodeRun, nodeRunInertKnobWarnings } from "../../src/workload/noderun-schema.js";
import { saveNodeRun } from "../../src/workload/noderun-store.js";
import { type ModelRun, ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

type RefusedResidencyPlan = Extract<ResidencyPlan, { ok: false }>;
type OkResidencyPlan = Extract<ResidencyPlan, { ok: true }>;

const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
] as const;

const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
const W = nodeRunInertKnobWarnings({
  metadata: { name: "local" },
  spec: { budget: { memoryGiB: 24 }, residency: { safetyMarginRatio: 0.5 } },
});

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

function inertKnobWarningsOf(result: ResidencyApplyProfileResult): string[] | undefined {
  return (result as { inertKnobWarnings?: string[] }).inertKnobWarnings;
}

function refusedPlan(warnings?: string[]): RefusedResidencyPlan {
  return {
    ok: false,
    reason: "Cooldown",
    detail: "residency plan refused: Cooldown",
    workloads: ["a"],
    retryAfterMs: 5_000,
    steps: [],
    budget: { memoryGiB: 24, source: "noderun" },
    ...(warnings === undefined ? {} : { inertKnobWarnings: warnings }),
  };
}

function okPlan(warnings?: string[]): OkResidencyPlan {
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
    ...(warnings === undefined ? {} : { inertKnobWarnings: warnings }),
  };
}

async function applyPlan(
  plan: ResidencyPlan,
  dryRun: boolean,
): Promise<ResidencyApplyProfileResult> {
  return await applyResidencyProfile({
    plan,
    dryRun,
    fenceIdentity: { ownerId: "inert-knob-test", incarnation: "i1" },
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

function localNodeRunManifest(): NodeRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name: "local", labels: {} },
    spec: {
      node: "local",
      budget: { memoryGiB: 24 },
      residency: { safetyMarginRatio: 0.5 },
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
  tmp = mkdtempSync(join(tmpdir(), "llamactl-apply-inert-knob-"));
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

describe("applyResidencyProfile inertKnobWarnings (#519)", () => {
  test("A1: a planner refusal keeps the warning for dry and wet calls", async () => {
    for (const dryRun of [true, false]) {
      const result = await applyPlan(refusedPlan(W), dryRun);

      expect(result.outcome).toBe("refused");
      expect(result.dryRun).toBe(dryRun);
      expect(result.refusal).toEqual({
        reason: "Cooldown",
        detail: "residency plan refused: Cooldown",
        retryAfterMs: 5_000,
        workloads: ["a"],
      });
      expect(inertKnobWarningsOf(result)).toEqual(W);
    }
    expect(existsSync(storePath)).toBe(false);
  });

  test("A2: a dry-run ok plan keeps the warning", async () => {
    const result = await applyPlan(okPlan(W), true);

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(inertKnobWarningsOf(result)).toEqual(W);
  });

  test("A4: a wet ok plan keeps the warning", async () => {
    // kills: the wet branch returning runWet's result without the warnings.
    const result = await applyPlan(okPlan(W), false);

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(stepCalls).toEqual([]);
    expect(inertKnobWarningsOf(result)).toEqual(W);
  });

  test("A5: a post-plan DesiredStateChanged refusal keeps the warning", async () => {
    const result = await applyResidencyProfile({
      plan: okPlan(W),
      dryRun: false,
      fenceIdentity: { ownerId: "inert-knob-test", incarnation: "i1" },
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
    expect(inertKnobWarningsOf(result)).toEqual(W);
    expect(existsSync(storePath)).toBe(false);
    expect(stepCalls).toEqual([]);
  });

  test("A6: a post-plan ManagedProfilePreflight refusal keeps the warning", async () => {
    const result = await applyResidencyProfile({
      plan: okPlan(W),
      dryRun: false,
      fenceIdentity: { ownerId: "inert-knob-test", incarnation: "i1" },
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
    expect(inertKnobWarningsOf(result)).toEqual(W);
    expect(existsSync(storePath)).toBe(false);
    expect(stepCalls).toEqual([]);
  });

  test("A3: the router reports a persisted NodeRun's warning", async () => {
    const manifest = localNodeRunManifest();
    seedRouterFixtureResidency(manifest);

    const result = await router.createCaller({}).residencyApplyProfile({
      node: "local",
      to: "code",
    });

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(inertKnobWarningsOf(result)).toEqual(nodeRunInertKnobWarnings(manifest));
  });

  test("G1: plans without warnings produce no warnings key", async () => {
    const refused = await applyPlan(refusedPlan(), true);
    const ok = await applyPlan(okPlan(), true);

    for (const result of [refused, ok]) {
      expect("inertKnobWarnings" in result).toBe(false);
    }
  });

  test("G3: plans with an empty warnings list produce no warnings key", async () => {
    // kills: dropping the warnings.length === 0 guard (an empty array would leak).
    const refused = await applyPlan(refusedPlan([]), true);
    const okDry = await applyPlan(okPlan([]), true);
    const okWet = await applyPlan(okPlan([]), false);

    expect(refused.outcome).toBe("refused");
    expect(okDry.ok).toBe(true);
    expect(okWet.ok).toBe(true);
    for (const result of [refused, okDry, okWet]) {
      expect("inertKnobWarnings" in result).toBe(false);
    }
  });

  test("G2: a pre-plan NotServingNode refusal carries no warnings key", async () => {
    seedRouterFixtureResidency(localNodeRunManifest());

    const result = await router.createCaller({}).residencyApplyProfile({
      node: "local",
      to: "code",
      dryRun: false,
      confirm: true,
    });

    expect(result.outcome).toBe("refused");
    expect(result.refusal?.reason).toBe("NotServingNode");
    expect("inertKnobWarnings" in result).toBe(false);
  });
});
