// Part of #519: residencyStatus reports when an explicit NodeRun budget makes
// safetyMarginRatio inert. At the pinned base the field does not exist, so the
// IN cases fail BY ASSERTION — never by an import or type error.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NodeRun, NodeRunResidency } from "../../src/workload/noderun-schema.js";

import { buildResidencyStatus } from "../../src/residency/procedures.js";
import { router } from "../../src/router.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";
import {
  nodeRunInertKnobWarnings,
  nodeRunKnobScopeMismatch,
} from "../../src/workload/noderun-schema.js";
import { saveNodeRun } from "../../src/workload/noderun-store.js";

const originalEnv = { ...process.env };
let tmp = "";
let storePath = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-inert-knob-"));
  storePath = join(tmp, "operations.sqlite");
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: tmp,
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: storePath,
  });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  tmp = "";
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

function buildStatus(node: string, nodeRuns?: NodeRun[]): unknown {
  const nodeRun = nodeRuns?.find((candidate) => candidate.metadata.name === node);
  return buildResidencyStatus({
    node,
    nodeRun,
    ...(nodeRuns !== undefined ? { nodeRuns } : {}),
    budgetGiB: 24,
    budgetSource: "computed",
    store: { path: storePath, present: false },
    servingNode: null,
    nowMs: 1_000_000,
  } as unknown as Parameters<typeof buildResidencyStatus>[0]);
}

function inertKnobWarningsOf(payload: unknown): string[] | undefined {
  return (payload as { inertKnobWarnings?: string[] }).inertKnobWarnings;
}

function knobScopeWarningsOf(payload: unknown): string[] | undefined {
  return (payload as { knobScopeWarnings?: string[] }).knobScopeWarnings;
}

function mismatch(manifest: NodeRun): string {
  const warning = nodeRunKnobScopeMismatch(manifest);
  if (warning === null) throw new Error("test fixture must be knob-scope mismatched");
  return warning;
}

describe("residencyStatus inertKnobWarnings (#519)", () => {
  test("IN1: the selected NodeRun reports a budget-inert safetyMarginRatio", () => {
    const manifest = nodeRunManifest({
      name: "gpu1",
      node: "gpu1",
      budget: { memoryGiB: 48 },
      residency: { safetyMarginRatio: 0.8 },
    });
    const expected = nodeRunInertKnobWarnings(manifest);

    const built = buildStatus("gpu1", [manifest]);

    expect(expected).toHaveLength(1);
    expect(inertKnobWarningsOf(built)).toEqual(expected);
  });

  test("IN2: the router reports a persisted NodeRun's budget-inert safetyMarginRatio", async () => {
    const manifest = nodeRunManifest({
      name: "gpu1",
      node: "gpu1",
      budget: { memoryGiB: 48 },
      residency: { safetyMarginRatio: 0.8 },
    });
    saveNodeRun(manifest, tmp);

    const res = await router.createCaller({}).residencyStatus({ node: "gpu1" });

    expect(res.nodeRun.present).toBe(true);
    expect(inertKnobWarningsOf(res)).toEqual(nodeRunInertKnobWarnings(manifest));
  });

  test("G1: budget alone emits no inert-knob warnings key", () => {
    const manifest = nodeRunManifest({
      name: "gpu1",
      node: "gpu1",
      budget: { memoryGiB: 48 },
    });

    const built = buildStatus("gpu1", [manifest]);

    expect("inertKnobWarnings" in (built as object)).toBe(false);
  });

  test("G2: safetyMarginRatio alone emits no inert-knob warnings key", () => {
    const manifest = nodeRunManifest({
      name: "gpu1",
      node: "gpu1",
      residency: { safetyMarginRatio: 0.8 },
    });

    const built = buildStatus("gpu1", [manifest]);

    expect("inertKnobWarnings" in (built as object)).toBe(false);
  });

  test("G3: no NodeRun emits no inert-knob warnings key", () => {
    const built = buildStatus("gpu1");

    expect("inertKnobWarnings" in (built as object)).toBe(false);
  });

  test("G4: a mis-scoped NodeRun emits only the knob-scope warning", () => {
    const infra = nodeRunManifest({
      name: "gpu1-infra",
      node: "gpu1",
      budget: { memoryGiB: 48 },
      residency: { safetyMarginRatio: 0.8 },
    });

    const built = buildStatus("gpu1", [infra]);

    expect("inertKnobWarnings" in (built as object)).toBe(false);
    expect(knobScopeWarningsOf(built)).toEqual([mismatch(infra)]);
  });

  test("G5: the router omits the key for a budget-only NodeRun", async () => {
    const manifest = nodeRunManifest({
      name: "gpu1",
      node: "gpu1",
      budget: { memoryGiB: 48 },
    });
    saveNodeRun(manifest, tmp);

    const res = await router.createCaller({}).residencyStatus({ node: "gpu1" });

    expect(res.nodeRun.present).toBe(true);
    expect("inertKnobWarnings" in res).toBe(false);
  });
});
