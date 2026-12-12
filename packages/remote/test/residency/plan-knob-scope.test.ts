// Part of #519
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildResidencyPlan } from "../../src/residency/procedures.js";
import { router } from "../../src/router.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";
import {
  type NodeRun,
  nodeRunInertKnobWarnings,
  nodeRunKnobScopeMismatch,
  type NodeRunResidency,
} from "../../src/workload/noderun-schema.js";
import { saveNodeRun } from "../../src/workload/noderun-store.js";
import { type ModelRun, ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

type BuildInput = Parameters<typeof buildResidencyPlan>[0];
type ObservedWorkloadState = "running" | "starting" | "stopped" | "unknown";

const NODE = "gpu1";
const NOW_MS = 1_000_000_000;
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";

const originalEnv = { ...process.env };
let tmp = "";
let workloadsDir = "";
let storePath = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-plan-knob-scope-"));
  workloadsDir = join(tmp, "workloads");
  storePath = join(tmp, "operations.sqlite");
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: storePath,
  });
  Reflect.deleteProperty(process.env, "LLAMACTL_NODE_NAME");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  tmp = "";
  workloadsDir = "";
});

type RunPhase = "Pending" | "Running" | "Failed" | "Stopped";

function runManifest(
  name: string,
  options: {
    node?: string;
    profiles?: string;
    phase?: RunPhase;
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
      node: options.node ?? NODE,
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

function p1Manifests(): ModelRun[] {
  return [
    runManifest("chat-a", { profiles: "chat", phase: "Running", expectedMemoryGiB: 10 }),
    runManifest("code-b", { profiles: "code", phase: "Stopped", expectedMemoryGiB: 12 }),
    runManifest("embed", { phase: "Running", expectedMemoryGiB: 1 }),
  ];
}

function p1Observed(): Map<string, ObservedWorkloadState> {
  return new Map<string, ObservedWorkloadState>([
    ["chat-a", "running"],
    ["code-b", "stopped"],
    ["embed", "running"],
  ]);
}

function p1Memory(): Map<string, number | null> {
  return new Map<string, number | null>([
    ["chat-a", 10],
    ["code-b", 12],
    ["embed", 1],
  ]);
}

function memoryWith(
  base: ReadonlyMap<string, number | null>,
  name: string,
  gib: number | null,
): Map<string, number | null> {
  return new Map<string, number | null>(base).set(name, gib);
}

function planInput(overrides: Partial<BuildInput> = {}): BuildInput {
  return {
    node: NODE,
    to: "code",
    nowMs: NOW_MS,
    servingNode: NODE,
    budgetGiB: 24,
    budgetSource: "noderun",
    modelRuns: p1Manifests(),
    modelHosts: [],
    observed: p1Observed(),
    memoryGiB: p1Memory(),
    store: { path: storePath, present: false },
    ...overrides,
  };
}

function planInputWithNodeRuns(
  nodeRuns: NodeRun[],
  overrides: Partial<BuildInput> = {},
): BuildInput {
  return { ...planInput(overrides), nodeRuns };
}

function nodeRunManifest(
  name: string,
  node: string,
  options: {
    budget?: { memoryGiB: number };
    residency?: NodeRunResidency;
  } = {},
): NodeRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name, labels: {} },
    spec: {
      node,
      infra: [],
      ...(options.budget === undefined ? {} : { budget: options.budget }),
      ...(options.residency === undefined ? {} : { residency: options.residency }),
    },
  };
}

function mismatch(manifest: NodeRun): string {
  const warning = nodeRunKnobScopeMismatch(manifest);
  if (warning === null) throw new Error("test fixture must be knob-scope mismatched");
  return warning;
}

function knobScopeWarningsOf(plan: unknown): string[] | undefined {
  return (plan as { knobScopeWarnings?: string[] }).knobScopeWarnings;
}

function inertKnobWarningsOf(plan: unknown): string[] | undefined {
  return (plan as { inertKnobWarnings?: string[] }).inertKnobWarnings;
}

function seedRouterFixtureResidency(manifest: NodeRun): void {
  saveWorkload(
    runManifest("chat-a", {
      node: "local",
      profiles: "chat",
      phase: "Running",
      expectedMemoryGiB: 10,
    }),
    workloadsDir,
  );
  saveWorkload(
    runManifest("code-b", {
      node: "local",
      profiles: "code",
      phase: "Stopped",
      expectedMemoryGiB: 12,
    }),
    workloadsDir,
  );
  saveNodeRun(manifest, workloadsDir);
}

describe("residencyPlan knobScopeWarnings (#519)", () => {
  test("K1: an ok plan reports a mis-scoped NodeRun targeting the node", () => {
    const infra = nodeRunManifest("gpu1-infra", "gpu1", {
      residency: { minResidencySeconds: 30 },
    });

    const plan = buildResidencyPlan(planInputWithNodeRuns([infra]));

    expect(plan.ok).toBe(true);
    expect(plan.budget).toEqual({ memoryGiB: 24, source: "noderun" });
    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(infra)]);
  });

  test("K2: a Cooldown planner refusal reports a mis-scoped NodeRun", () => {
    const infra = nodeRunManifest("gpu1-infra", "gpu1", {
      residency: { switchCooldownSeconds: 60 },
    });

    const plan = buildResidencyPlan(
      planInputWithNodeRuns([infra], {
        residency: { switchCooldownSeconds: 60 },
        lastSwitchAtMs: NOW_MS - 10_000,
      }),
    );

    expect(plan.ok).toBe(false);
    expect(plan.ok ? null : plan.reason).toBe("Cooldown");
    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(infra)]);
  });

  test("K3: knob-scope warnings sort by NodeRun metadata.name", () => {
    const zz = nodeRunManifest("zz-gpu1", "gpu1", {
      residency: { minResidencySeconds: 30 },
    });
    const aa = nodeRunManifest("aa-gpu1", "gpu1", {
      residency: { minResidencySeconds: 30 },
    });

    const plan = buildResidencyPlan(planInputWithNodeRuns([zz, aa]));

    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(aa), mismatch(zz)]);
  });

  test("K4: the router reports a persisted mis-scoped NodeRun selected by name", async () => {
    const manifest = nodeRunManifest("local", "other", {
      budget: { memoryGiB: 24 },
      residency: { minResidencySeconds: 0 },
    });
    seedRouterFixtureResidency(manifest);

    const plan = await router.createCaller({}).residencyPlan({ node: "local", to: "code" });

    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(manifest)]);
  });

  test("K5: knob-scope warnings precede inert-knob warnings on the selected NodeRun", () => {
    const selected = nodeRunManifest("gpu1", "gpu2", {
      budget: { memoryGiB: 24 },
      residency: { safetyMarginRatio: 0.5 },
    });

    const plan = buildResidencyPlan(
      planInputWithNodeRuns([selected], { residency: { safetyMarginRatio: 0.5 } }),
    );
    const keys = Object.keys(plan);

    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(selected)]);
    expect(inertKnobWarningsOf(plan)).toEqual(nodeRunInertKnobWarnings(selected));
    expect(keys.indexOf("knobScopeWarnings")).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf("knobScopeWarnings")).toBeLessThan(keys.indexOf("inertKnobWarnings"));
  });

  test("G1: a correctly scoped NodeRun adds no knobScopeWarnings key", () => {
    const scoped = nodeRunManifest("gpu1", "gpu1", {
      residency: { minResidencySeconds: 30 },
    });

    const plan = buildResidencyPlan(planInputWithNodeRuns([scoped]));

    expect("knobScopeWarnings" in plan).toBe(false);
  });

  test("G2: an infra-only NodeRun with a different name adds no knobScopeWarnings key", () => {
    const infraOnly = nodeRunManifest("gpu1-infra", "gpu1");

    const plan = buildResidencyPlan(planInputWithNodeRuns([infraOnly]));

    expect("knobScopeWarnings" in plan).toBe(false);
  });

  test("K6: an UnknownMemory assembly refusal reports a mis-scoped NodeRun", () => {
    const infra = nodeRunManifest("gpu1-infra", "gpu1", {
      residency: { minResidencySeconds: 30 },
    });

    const plan = buildResidencyPlan(
      planInputWithNodeRuns([infra], {
        memoryGiB: memoryWith(p1Memory(), "code-b", null),
      }),
    );

    expect(plan.ok).toBe(false);
    expect(plan.ok ? null : plan.reason).toBe("UnknownMemory");
    expect("budget" in plan).toBe(false);
    expect("inertKnobWarnings" in plan).toBe(false);
    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(infra)]);
  });

  test("K7: a NotOptedIn assembly refusal reports a mis-scoped NodeRun", () => {
    const infra = nodeRunManifest("gpu1-infra", "gpu1", {
      residency: { minResidencySeconds: 30 },
    });
    const modelRuns = [
      runManifest("chat-a", { phase: "Running", expectedMemoryGiB: 10 }),
      runManifest("code-b", { phase: "Stopped", expectedMemoryGiB: 12 }),
      runManifest("embed", { phase: "Running", expectedMemoryGiB: 1 }),
    ];

    const plan = buildResidencyPlan(planInputWithNodeRuns([infra], { modelRuns }));

    expect(plan.ok).toBe(false);
    expect(plan.ok ? null : plan.reason).toBe("NotOptedIn");
    expect("budget" in plan).toBe(false);
    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(infra)]);
  });

  test("K8: a StoreUnreadable refusal reports a mis-scoped NodeRun", () => {
    const infra = nodeRunManifest("gpu1-infra", "gpu1", {
      residency: { minResidencySeconds: 30 },
    });

    const plan = buildResidencyPlan(
      planInputWithNodeRuns([infra], {
        store: { path: storePath, present: true, error: "boom" },
        servingNode: NODE,
      }),
    );

    expect(plan.ok).toBe(false);
    expect(plan.ok ? null : plan.reason).toBe("StoreUnreadable");
    expect("budget" in plan).toBe(false);
    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(infra)]);
  });

  test("K9: a LifecycleUnreadable refusal reports a mis-scoped NodeRun", () => {
    const infra = nodeRunManifest("gpu1-infra", "gpu1", {
      residency: { minResidencySeconds: 30 },
    });

    const plan = buildResidencyPlan(
      planInputWithNodeRuns([infra], {
        residency: { minResidencySeconds: 300 },
        store: { path: storePath, present: true, nonterminal: [], lifecycleError: "boom" },
      }),
    );

    expect(plan.ok).toBe(false);
    expect(plan.ok ? null : plan.reason).toBe("LifecycleUnreadable");
    expect("budget" in plan).toBe(false);
    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(infra)]);
  });

  test("K10: a DuplicateId assembly refusal reports a mis-scoped NodeRun", () => {
    const infra = nodeRunManifest("gpu1-infra", "gpu1", {
      residency: { minResidencySeconds: 30 },
    });
    const modelRuns = [
      ...p1Manifests(),
      runManifest("chat-a", { profiles: "chat", phase: "Running", expectedMemoryGiB: 10 }),
    ];

    const plan = buildResidencyPlan(planInputWithNodeRuns([infra], { modelRuns }));

    expect(plan.ok).toBe(false);
    expect(plan.ok ? null : plan.reason).toBe("DuplicateId");
    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(infra)]);
  });

  test("K11: the router reports a mis-scoped NodeRun on a NotOptedIn refusal", async () => {
    for (const manifest of [
      runManifest("chat-a", { node: "local", phase: "Running", expectedMemoryGiB: 10 }),
      runManifest("code-b", { node: "local", phase: "Stopped", expectedMemoryGiB: 12 }),
    ]) {
      saveWorkload(manifest, workloadsDir);
    }
    const manifest = nodeRunManifest("local", "other", {
      residency: { minResidencySeconds: 0 },
    });
    saveNodeRun(manifest, workloadsDir);

    const plan = await router.createCaller({}).residencyPlan({ node: "local", to: "code" });

    expect(plan.ok).toBe(false);
    expect(plan.ok ? null : plan.reason).toBe("NotOptedIn");
    expect("budget" in plan).toBe(false);
    expect(knobScopeWarningsOf(plan)).toEqual([mismatch(manifest)]);
  });

  test("G3b: an UnknownMemory refusal with a correctly scoped NodeRun adds no knobScopeWarnings key", () => {
    const scoped = nodeRunManifest("gpu1", "gpu1", {
      residency: { minResidencySeconds: 30 },
    });

    const plan = buildResidencyPlan(
      planInputWithNodeRuns([scoped], {
        memoryGiB: memoryWith(p1Memory(), "code-b", null),
      }),
    );

    expect(plan.ok).toBe(false);
    expect(plan.ok ? null : plan.reason).toBe("UnknownMemory");
    expect("budget" in plan).toBe(false);
    expect("knobScopeWarnings" in plan).toBe(false);
  });

  test("G4: omitting nodeRuns adds no knobScopeWarnings key", () => {
    const plan = buildResidencyPlan(planInput());

    expect("knobScopeWarnings" in plan).toBe(false);
  });
});
