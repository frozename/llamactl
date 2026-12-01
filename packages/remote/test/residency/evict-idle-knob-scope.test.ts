// #519: knob-scope warnings on `residencyEvictIdle`. Mis-scoped persisted
// NodeRuns cannot be applied anew, but pre-existing manifests can still be on
// disk; eviction reports them on both refusals and successful dry/wet runs.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NodeRun, NodeRunResidency } from "../../src/workload/noderun-schema.js";

import {
  type IdleEvictTarget,
  type ResidencyStatusIdleEviction,
  runIdleEviction,
} from "../../src/residency/procedures.js";
import { router } from "../../src/router.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { nodeRunKnobScopeMismatch } from "../../src/workload/noderun-schema.js";
import { saveNodeRun } from "../../src/workload/noderun-store.js";

const NOW_MS = 1_000_000;
const WINDOW_SECONDS = 600;

const originalEnv = { ...process.env };
let tmp = "";
let workloadsDir = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-evict-idle-knob-scope-"));
  workloadsDir = join(tmp, "workloads");
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(tmp, "residency", "operations.sqlite"),
    LLAMACTL_NODE_NAME: "local",
  });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  tmp = "";
  workloadsDir = "";
});

function nodeRunManifest(options: {
  name: string;
  node: string;
  residency?: NodeRunResidency;
  budget?: { memoryGiB: number };
}): NodeRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name: options.name, labels: {} },
    spec: {
      node: options.node,
      infra: [],
      ...(options.budget !== undefined ? { budget: options.budget } : {}),
      ...(options.residency !== undefined ? { residency: options.residency } : {}),
    },
  };
}

function mismatch(manifest: NodeRun): string {
  const warning = nodeRunKnobScopeMismatch(manifest);
  if (warning === null) throw new Error("test fixture must be knob-scope mismatched");
  return warning;
}

function availableSnapshot(): ResidencyStatusIdleEviction {
  return {
    status: "available",
    scope: "serving-process",
    advisory: true,
    idleEvictSeconds: WINDOW_SECONDS,
    workloads: [],
  };
}

function disabledSnapshot(): ResidencyStatusIdleEviction {
  return { status: "disabled", scope: "serving-process" };
}

function throwingStop(): (workload: string, kind: "modelrun" | "modelhost") => Promise<never> {
  return () => Promise.reject(new Error("stop must not be called"));
}

function knobScopeFixtures(): {
  zeta: NodeRun;
  local: NodeRun;
  alpha: NodeRun;
  other: NodeRun;
  all: NodeRun[];
} {
  const zeta = nodeRunManifest({
    name: "zeta",
    node: "local",
    budget: { memoryGiB: 8 },
  });
  const local = nodeRunManifest({
    name: "local",
    node: "local",
    residency: { idleEvictSeconds: WINDOW_SECONDS },
  });
  const alpha = nodeRunManifest({
    name: "alpha",
    node: "local",
    residency: { minResidencySeconds: 60 },
  });
  const other = nodeRunManifest({
    name: "other",
    node: "elsewhere",
    residency: { idleEvictSeconds: WINDOW_SECONDS },
  });
  return { zeta, local, alpha, other, all: [zeta, local, alpha, other] };
}

async function runWithKnobScope(input: {
  idleEviction: ResidencyStatusIdleEviction;
  targets: readonly IdleEvictTarget[] | null;
  nodeRuns?: NodeRun[];
}): Promise<unknown> {
  return await runIdleEviction({
    idleEviction: input.idleEviction,
    leaseRegistry: null,
    nowMs: NOW_MS,
    targets: input.targets,
    stop: throwingStop(),
    ...(input.nodeRuns === undefined
      ? {}
      : { knobScope: { node: "local", nodeRuns: input.nodeRuns } }),
  });
}

async function expectNoKnobScopeWarningsKey(
  idleEviction: ResidencyStatusIdleEviction,
  targets: readonly IdleEvictTarget[] | null,
  nodeRuns?: NodeRun[],
): Promise<void> {
  const result = await runWithKnobScope({
    idleEviction,
    targets,
    ...(nodeRuns === undefined ? {} : { nodeRuns }),
  });
  expect(typeof result).toBe("object");
  expect(result).not.toBeNull();
  expect("knobScopeWarnings" in (result as object)).toBe(false);
}

describe("residencyEvictIdle knobScopeWarnings (#519)", () => {
  test("E1: a Disabled refusal carries knob-scope warnings", async () => {
    const gpu = nodeRunManifest({
      name: "gpu",
      node: "local",
      residency: { idleEvictSeconds: WINDOW_SECONDS },
    });

    const result = await runWithKnobScope({
      idleEviction: disabledSnapshot(),
      targets: null,
      nodeRuns: [gpu],
    });

    expect(result).toEqual({
      ok: false,
      reason: "Disabled",
      knobScopeWarnings: [mismatch(gpu)],
    });
  });

  test("E5: an unavailable refusal carries knob-scope warnings", async () => {
    const gpu = nodeRunManifest({
      name: "gpu",
      node: "local",
      residency: { idleEvictSeconds: WINDOW_SECONDS },
    });

    const result = await runWithKnobScope({
      idleEviction: { status: "unavailable", scope: "serving-process", reason: "NotServingNode" },
      targets: null,
      nodeRuns: [gpu],
    });

    expect(result).toEqual({
      ok: false,
      reason: "NotServingNode",
      knobScopeWarnings: [mismatch(gpu)],
    });
  });

  test("E2: a dry ok result carries sorted knob-scope warnings", async () => {
    const fixture = knobScopeFixtures();

    const result = await runWithKnobScope({
      idleEviction: availableSnapshot(),
      targets: null,
      nodeRuns: fixture.all,
    });

    expect(result).toEqual({
      ok: true,
      dryRun: true,
      windowSeconds: WINDOW_SECONDS,
      rows: [],
      knobScopeWarnings: [mismatch(fixture.alpha), mismatch(fixture.zeta)],
    });
  });

  test("E3: a wet ok result carries the same sorted knob-scope warnings", async () => {
    const fixture = knobScopeFixtures();

    const result = await runWithKnobScope({
      idleEviction: availableSnapshot(),
      targets: [],
      nodeRuns: fixture.all,
    });

    expect(result).toEqual({
      ok: true,
      dryRun: false,
      windowSeconds: WINDOW_SECONDS,
      rows: [],
      knobScopeWarnings: [mismatch(fixture.alpha), mismatch(fixture.zeta)],
    });
  });

  test("E4: the router carries a persisted mis-scoped NodeRun warning on Disabled", async () => {
    const gpu = nodeRunManifest({
      name: "gpu",
      node: "local",
      residency: { idleEvictSeconds: WINDOW_SECONDS },
    });
    saveNodeRun(gpu, workloadsDir);

    const result = await router.createCaller({}).residencyEvictIdle({ node: "local" });

    expect(result as unknown).toEqual({
      ok: false,
      reason: "Disabled",
      knobScopeWarnings: [mismatch(gpu)],
    });
  });

  test("G1: results omit knobScopeWarnings without mismatched knobs", async () => {
    const correctlyScoped = nodeRunManifest({
      name: "local",
      node: "local",
      residency: { idleEvictSeconds: WINDOW_SECONDS },
    });
    const infraOnly = nodeRunManifest({ name: "local-infra", node: "local" });
    const cases: (NodeRun[] | undefined)[] = [undefined, [correctlyScoped, infraOnly]];

    for (const nodeRuns of cases) {
      await expectNoKnobScopeWarningsKey(disabledSnapshot(), null, nodeRuns);
      await expectNoKnobScopeWarningsKey(availableSnapshot(), null, nodeRuns);
      await expectNoKnobScopeWarningsKey(availableSnapshot(), [], nodeRuns);
    }
  });

  test("G2: the router omits knobScopeWarnings for a correctly scoped NodeRun", async () => {
    const scoped = nodeRunManifest({
      name: "local",
      node: "local",
      residency: { idleEvictSeconds: WINDOW_SECONDS },
    });
    saveNodeRun(scoped, workloadsDir);

    const result = await router.createCaller({}).residencyEvictIdle({ node: "local" });

    expect("knobScopeWarnings" in result).toBe(false);
  });
});
