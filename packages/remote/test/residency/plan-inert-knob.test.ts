// Part of #519
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildResidencyPlan } from "../../src/residency/procedures.js";
import { router } from "../../src/router.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { type NodeRun, nodeRunInertKnobWarnings } from "../../src/workload/noderun-schema.js";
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
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-plan-inert-knob-"));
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

const INERT_MANIFEST = {
  metadata: { name: "gpu1" },
  spec: { budget: { memoryGiB: 24 }, residency: { safetyMarginRatio: 0.5 } },
};
const EXPECTED = nodeRunInertKnobWarnings(INERT_MANIFEST);

function inertKnobWarningsOf(plan: unknown): string[] | undefined {
  return (plan as { inertKnobWarnings?: string[] }).inertKnobWarnings;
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

describe("residencyPlan inertKnobWarnings (#519)", () => {
  test("P1: an ok plan reports a budget-inert safetyMarginRatio", () => {
    expect(EXPECTED).toHaveLength(1);

    const plan = buildResidencyPlan(planInput({ residency: { safetyMarginRatio: 0.5 } }));

    expect(plan.ok).toBe(true);
    expect(plan.budget).toEqual({ memoryGiB: 24, source: "noderun" });
    expect(inertKnobWarningsOf(plan)).toEqual(EXPECTED);
  });

  test("P2: a planner refusal reports a budget-inert safetyMarginRatio", () => {
    const plan = buildResidencyPlan(
      planInput({
        residency: { safetyMarginRatio: 0.5, switchCooldownSeconds: 60 },
        lastSwitchAtMs: NOW_MS - 10_000,
      }),
    );

    expect(plan.ok).toBe(false);
    expect(plan.ok ? null : plan.reason).toBe("Cooldown");
    expect(plan.budget).toEqual({ memoryGiB: 24, source: "noderun" });
    expect(inertKnobWarningsOf(plan)).toEqual(EXPECTED);
  });

  test("P3: the router reports a persisted NodeRun's budget-inert safetyMarginRatio", async () => {
    const manifest = localNodeRunManifest();
    seedRouterFixtureResidency(manifest);

    const plan = await router.createCaller({}).residencyPlan({
      node: "local",
      to: "code",
    });

    expect(plan.budget).toEqual({ memoryGiB: 24, source: "noderun" });
    expect(inertKnobWarningsOf(plan)).toEqual(nodeRunInertKnobWarnings(manifest));
  });

  test("G1: a computed budget emits no inert-knob warnings key", () => {
    const plan = buildResidencyPlan(
      planInput({ budgetSource: "computed", residency: { safetyMarginRatio: 0.5 } }),
    );

    expect(plan.budget?.source).toBe("computed");
    expect("inertKnobWarnings" in plan).toBe(false);
  });

  test("G2: a NodeRun budget without safetyMarginRatio emits no warnings key", () => {
    const plan = buildResidencyPlan(planInput({ residency: { minResidencySeconds: 0 } }));

    expect("inertKnobWarnings" in plan).toBe(false);
  });

  test("G3: no residency policy emits no warnings key", () => {
    const plan = buildResidencyPlan(planInput({ residency: null }));

    expect("inertKnobWarnings" in plan).toBe(false);
  });

  test("G4: an assembly refusal carries neither budget nor warnings", () => {
    const plan = buildResidencyPlan(
      planInput({
        residency: { safetyMarginRatio: 0.5 },
        memoryGiB: memoryWith(p1Memory(), "code-b", null),
      }),
    );

    expect(plan.ok).toBe(false);
    expect(plan.ok ? null : plan.reason).toBe("UnknownMemory");
    expect("budget" in plan).toBe(false);
    expect("inertKnobWarnings" in plan).toBe(false);
  });
});
