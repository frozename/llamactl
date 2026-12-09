// Part of #519 — residencyPlan / residencyApplyProfile must refuse
// NodeRunInvalid when no valid NodeRun is named `node` but a NodeRun file
// named for it fails validation: the file's spec.budget and spec.residency
// (minResidencySeconds, switchCooldownSeconds, safetyMarginRatio) cannot be
// verified, so the plan fails closed instead of sizing blind. A valid
// NodeRun named `node` still wins over an invalid file, invalid files for
// other nodes are ignored, and StoreUnreadable / Cooldown refusals lose
// precedence to NodeRunInvalid.
//
// Unit cases call buildResidencyPlan directly with an `invalidNodeRuns`
// input (an InvalidNodeRunFile[] from noderun-store, the shape
// listInvalidNodeRuns reports); router cases write a raw invalid `local.yaml`
// NodeRun into the tmp workloads dir and drive residencyPlan /
// residencyApplyProfile through router.createCaller.
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ObservedWorkloadState } from "../../src/residency/coordinator.js";
import type { ResidencyStoreSnapshot } from "../../src/residency/store.js";

import { buildResidencyPlan } from "../../src/residency/procedures.js";
import { router } from "../../src/router.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { nodeRunKnobScopeMismatch, NodeRunSchema } from "../../src/workload/noderun-schema.js";
import {
  type InvalidNodeRunFile,
  listInvalidNodeRuns,
  nodeRunPath,
  saveNodeRun,
} from "../../src/workload/noderun-store.js";
import { type ModelRun, ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

type PlanInput = Parameters<typeof buildResidencyPlan>[0];
type PlanInputWithInvalidNodeRuns = PlanInput & {
  invalidNodeRuns?: readonly InvalidNodeRunFile[];
};

const NODE = "gpu1";
const NOW_MS = 1_000_000_000;
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
const STORE_PATH = "/residency/operations.sqlite";
const BOGUS_ERROR = "spec.residency: Unrecognized key(s) in object: 'bogusKnob'";

function invalidGpu1(): InvalidNodeRunFile {
  return { file: "gpu1.yaml", name: "gpu1", node: "gpu1", error: BOGUS_ERROR };
}

type RunPhase = "Pending" | "Running" | "Failed" | "Stopped";

interface RunManifestOptions {
  node?: string;
  profiles?: string;
  phase?: RunPhase;
  expectedMemoryGiB?: number;
}

function runManifest(name: string, options: RunManifestOptions = {}): ModelRun {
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

function planInput(
  overrides: Partial<PlanInput> & { invalidNodeRuns?: readonly InvalidNodeRunFile[] } = {},
): PlanInputWithInvalidNodeRuns {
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
    store: { path: STORE_PATH, present: false },
    ...overrides,
  };
}

// A valid NodeRun named `gpu1`, the shape listNodeRuns would return for a
// well-formed gpu1.yaml.
function validGpu1NodeRun(): ReturnType<typeof NodeRunSchema.parse> {
  return NodeRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name: "gpu1", labels: {} },
    spec: {
      node: "gpu1",
      budget: { memoryGiB: 24 },
      residency: { switchCooldownSeconds: 300 },
      infra: [],
    },
  });
}

describe("buildResidencyPlan invalid NodeRun (#519)", () => {
  test("R1: an invalid canonical NodeRun file for the planned node refuses NodeRunInvalid", () => {
    // kills: buildResidencyPlan ignoring invalidNodeRuns and planning with a
    // budget and knobs it cannot verify (the base fail-open).
    const plan = buildResidencyPlan(planInput({ invalidNodeRuns: [invalidGpu1()] }));
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.reason).toBe("NodeRunInvalid");
    expect(plan.workloads).toEqual([]);
    expect(plan.steps).toEqual([]);
    expect(plan.retryAfterMs).toBeNull();
    expect(plan.detail).toBe(
      "residency plan refused: NodeRun file 'gpu1.yaml' for node 'gpu1' failed validation (spec.residency: Unrecognized key(s) in object: 'bogusKnob'); its spec.budget and spec.residency (minResidencySeconds, switchCooldownSeconds, safetyMarginRatio) cannot be verified",
    );
  });

  test("R2: an invalid file matched by file name alone refuses NodeRunInvalid", () => {
    // kills: matching only by metadata.name, so a file that fails before its
    // metadata can be read escapes the refusal.
    const plan = buildResidencyPlan(
      planInput({ invalidNodeRuns: [{ file: "gpu1.yaml", name: null, node: null, error: "x" }] }),
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.reason).toBe("NodeRunInvalid");
    expect(plan.detail).toContain("NodeRun file 'gpu1.yaml'");
  });

  test("R2b: an invalid file matched by metadata.name refuses, ordered by file", () => {
    // kills: matching only by canonical file name, and naming an
    // arbitrary matching file instead of the lowest one.
    const named = buildResidencyPlan(
      planInput({
        invalidNodeRuns: [{ file: "custom.yaml", name: "gpu1", node: null, error: "x" }],
      }),
    );
    expect(named.ok).toBe(false);
    if (named.ok) return;
    expect(named.reason).toBe("NodeRunInvalid");
    expect(named.detail).toContain("'custom.yaml'");

    const both = buildResidencyPlan(
      planInput({
        invalidNodeRuns: [
          { file: "b.yaml", name: "gpu1", node: null, error: "x" },
          { file: "a.yaml", name: "gpu1", node: null, error: "x" },
        ],
      }),
    );
    expect(both.ok).toBe(false);
    if (both.ok) return;
    expect(both.reason).toBe("NodeRunInvalid");
    expect(both.detail).toContain("'a.yaml'");
    expect(both.detail).not.toContain("'b.yaml'");
  });

  test("R3: NodeRunInvalid pre-empts a StoreUnreadable refusal and a Cooldown refusal", () => {
    // kills: the invalid-NodeRun check running after the store and cooldown
    // checks, so a poisoned store or an active window masks the refusal.
    const unreadable: ResidencyStoreSnapshot = { path: STORE_PATH, present: true, error: "boom" };
    const storeRefusal = buildResidencyPlan(
      planInput({ store: unreadable, invalidNodeRuns: [invalidGpu1()] }),
    );
    expect(storeRefusal.ok).toBe(false);
    if (storeRefusal.ok) return;
    expect(storeRefusal.reason).toBe("NodeRunInvalid");

    const cooldownRefusal = buildResidencyPlan(
      planInput({
        residency: { switchCooldownSeconds: 300 },
        lastSwitchAtMs: NOW_MS - 10_000,
        invalidNodeRuns: [invalidGpu1()],
      }),
    );
    expect(cooldownRefusal.ok).toBe(false);
    if (cooldownRefusal.ok) return;
    expect(cooldownRefusal.reason).toBe("NodeRunInvalid");
  });

  test("R4: the refusal still carries knobScopeWarnings for a mis-scoped NodeRun", () => {
    // kills: the refusal dropping the advisory knobScopeWarnings the base
    // attaches to every result.
    const misScoped = NodeRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "NodeRun",
      metadata: { name: "other", labels: {} },
      spec: {
        node: "gpu1",
        residency: { minResidencySeconds: 300 },
        infra: [],
      },
    });
    const plan = buildResidencyPlan(
      planInput({ nodeRuns: [misScoped], invalidNodeRuns: [invalidGpu1()] }),
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.reason).toBe("NodeRunInvalid");
    const mismatch = nodeRunKnobScopeMismatch(misScoped);
    expect(mismatch).not.toBeNull();
    if (mismatch === null) return;
    expect(plan.knobScopeWarnings).toEqual([mismatch]);
  });

  test("G1: a valid NodeRun named the node wins over an invalid duplicate-named file", () => {
    // guards: an invalid shadowed copy of a valid NodeRun must not refuse.
    const plan = buildResidencyPlan(
      planInput({
        nodeRuns: [validGpu1NodeRun()],
        invalidNodeRuns: [{ file: "gpu1-old.yaml", name: "gpu1", node: "gpu1", error: "x" }],
      }),
    );
    expect(plan.ok).toBe(true);
  });

  test("G2: an invalid file for another node does not refuse", () => {
    // guards: refusing on unrelated nodes' invalid files.
    const plan = buildResidencyPlan(
      planInput({
        invalidNodeRuns: [{ file: "gpu2.yaml", name: "gpu2", node: "gpu2", error: "x" }],
      }),
    );
    expect(plan.ok).toBe(true);
  });

  test("G3: no invalidNodeRuns key plans exactly as an empty invalidNodeRuns", () => {
    // guards: the new check changing plans when there is nothing to report.
    const withKey = buildResidencyPlan(planInput({ invalidNodeRuns: [] }));
    const without = buildResidencyPlan(planInput());
    expect(without).toEqual(withKey);
    expect(without.ok).toBe(true);
  });

  test("G5: a valid NodeRun wins even over an invalid canonical <node>.yaml", () => {
    // guards: the canonical file name vetoing a valid duplicate-named file.
    const plan = buildResidencyPlan(
      planInput({
        nodeRuns: [validGpu1NodeRun()],
        invalidNodeRuns: [{ file: "gpu1.yaml", name: "gpu1", node: "gpu1", error: "x" }],
      }),
    );
    expect(plan.ok).toBe(true);
  });

  test("G6: an invalid entry whose only match is spec.node does not refuse", () => {
    // guards: the refusal matching by spec.node, which keys nothing.
    const plan = buildResidencyPlan(
      planInput({ invalidNodeRuns: [{ file: "x.yaml", name: "x", node: "gpu1", error: "x" }] }),
    );
    expect(plan.ok).toBe(true);
  });
});

const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
] as const;

type StepOutcome = { ok: true } | { ok: false; detail: string };

type ApplyProfileSteps = {
  stop: (workload: string) => Promise<StepOutcome>;
  start: (workload: string) => Promise<StepOutcome>;
};

type ApplyProfileModule = {
  __setResidencyApplyProfileStepsForTests: (steps: ApplyProfileSteps | null) => void;
};

type RouterPlanResult = {
  ok: boolean;
  reason?: string;
  detail?: string;
  workloads?: string[];
};

type ApplyProfileResult = {
  ok: boolean;
  outcome: string;
  detail?: string;
  refusal?: { reason: string; detail: string };
};

type ApplyProfileInput = {
  node: string;
  to: string;
  from?: string;
  dryRun?: boolean;
  confirm?: boolean;
};

let tmp = "";
let workloadsDir = "";
let storePath = "";
let stepCalls: [string, string][] = [];

function recordingSteps(): ApplyProfileSteps {
  return {
    stop: (workload: string): Promise<{ ok: true }> => {
      stepCalls.push(["stop", workload]);
      return Promise.resolve({ ok: true });
    },
    start: (workload: string): Promise<{ ok: true }> => {
      stepCalls.push(["start", workload]);
      return Promise.resolve({ ok: true });
    },
  };
}

async function applyProfileModule(): Promise<ApplyProfileModule> {
  const mod = (await import("../../src/residency/apply-profile.js").catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return mod as unknown as ApplyProfileModule;
}

async function installStepsFake(): Promise<void> {
  const mod = await applyProfileModule();
  expect(typeof mod.__setResidencyApplyProfileStepsForTests).toBe("function");
  mod.__setResidencyApplyProfileStepsForTests(recordingSteps());
}

async function resetStepsSeam(): Promise<void> {
  const mod = (await import("../../src/residency/apply-profile.js").catch(() => ({}))) as Record<
    string,
    unknown
  >;
  const reset = mod["__setResidencyApplyProfileStepsForTests"];
  if (typeof reset === "function") {
    (reset as (steps: ApplyProfileSteps | null) => void)(null);
  }
}

function seedRouterFixture(): void {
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
}

// Writes a raw NodeRun with an unknown residency knob straight into the
// workloads dir, the location listNodeRuns / listInvalidNodeRuns read
// (nodeRunPath: <dir>/<name>.yaml), so no valid local NodeRun exists.
function seedInvalidNodeRunFile(): void {
  const raw = [
    "apiVersion: llamactl/v1",
    "kind: NodeRun",
    "metadata:",
    "  name: local",
    "  labels: {}",
    "spec:",
    "  node: local",
    "  budget:",
    "    memoryGiB: 24",
    "  residency:",
    "    switchCooldownSeconds: 300",
    "    bogusKnob: 1",
    "  infra: []",
    "",
  ].join("\n");
  writeFileSync(nodeRunPath("local", workloadsDir), raw, "utf8");
}

function expectOneInvalidLocalNodeRun(): void {
  const invalid = listInvalidNodeRuns(workloadsDir);
  expect(invalid).toHaveLength(1);
  expect(invalid[0]?.file).toBe("local.yaml");
}

async function residencyPlan(input: { node: string; to: string }): Promise<RouterPlanResult> {
  const procs = (router as unknown as { _def: { procedures: Record<string, unknown> } })._def
    .procedures;
  expect(Object.keys(procs)).toContain("residencyPlan");
  const caller = router.createCaller({}) as unknown as {
    residencyPlan: (i: { node: string; to: string }) => Promise<RouterPlanResult>;
  };
  return await caller.residencyPlan(input);
}

async function applyProfile(input: ApplyProfileInput): Promise<ApplyProfileResult> {
  const procs = (router as unknown as { _def: { procedures: Record<string, unknown> } })._def
    .procedures;
  expect(Object.keys(procs)).toContain("residencyApplyProfile");
  const caller = router.createCaller({}) as unknown as {
    residencyApplyProfile: (i: ApplyProfileInput) => Promise<ApplyProfileResult>;
  };
  return await caller.residencyApplyProfile(input);
}

describe("residencyPlan / residencyApplyProfile invalid-NodeRun router (#519)", () => {
  let savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "llamactl-plan-invalid-noderun-"));
    workloadsDir = join(tmp, "workloads");
    storePath = join(tmp, "residency-state", "operations.sqlite");
    savedEnv = {};
    for (const key of ROUTER_ENV_KEYS) savedEnv[key] = process.env[key];
    Object.assign(process.env, {
      LLAMACTL_WORKLOADS_DIR: workloadsDir,
      LLAMACTL_CONFIG: join(tmp, "config-missing"),
      DEV_STORAGE: join(tmp, "dev"),
      LLAMACTL_RESIDENCY_STORE: storePath,
      LLAMACTL_NODE_NAME: "local",
    });
    setResidencyLeaseRegistry(null);
    stepCalls = [];
  });

  afterEach(async () => {
    await resetStepsSeam();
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
  });

  test("R5: residencyPlan refuses NodeRunInvalid through the router", async () => {
    // kills: the router path not reporting invalid NodeRun files. Asserts
    // only the new reason: the base plan succeeds with a computed budget.
    seedRouterFixture();
    seedInvalidNodeRunFile();
    expectOneInvalidLocalNodeRun();

    const result = await residencyPlan({ node: "local", to: "code" });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("NodeRunInvalid");
    expect(result.detail).toContain("NodeRun file 'local.yaml' for node 'local' failed validation");
  });

  test("R6: a wet apply-profile refuses before any step on an invalid NodeRun file", async () => {
    // kills: a wet switch executing against a node whose budget and knobs
    // come from a file that fails validation.
    seedRouterFixture();
    seedInvalidNodeRunFile();
    expectOneInvalidLocalNodeRun();
    await installStepsFake();

    const result: ApplyProfileResult = await applyProfile({
      node: "local",
      to: "code",
      from: "chat",
      dryRun: false,
      confirm: true,
    }).catch(
      (e: unknown): ApplyProfileResult => ({ ok: true, outcome: "threw", detail: String(e) }),
    );

    expect(result.ok).toBe(false);
    expect(result.outcome).toBe("refused");
    expect(result.refusal?.reason).toBe("NodeRunInvalid");
    expect(stepCalls).toEqual([]);
  });

  test("G4: a valid local NodeRun plans ok with no invalid file", async () => {
    // guards: the fixture refusing on its own.
    seedRouterFixture();
    saveNodeRun(
      {
        apiVersion: "llamactl/v1",
        kind: "NodeRun",
        metadata: { name: "local", labels: {} },
        spec: {
          node: "local",
          budget: { memoryGiB: 24 },
          residency: {},
          infra: [],
        },
      },
      workloadsDir,
    );

    const result = await residencyPlan({ node: "local", to: "code" });

    expect(result.ok).toBe(true);
  });
});
