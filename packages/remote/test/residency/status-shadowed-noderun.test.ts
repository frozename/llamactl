// #519: residencyStatus surfaces NodeRun files whose metadata.name is already
// provided by another file, so their knobs are never read. They must report via
// shadowedNodeRunWarnings, in the same text the controller serve prints. At the
// pinned base the input and output fields do not exist, so the IN cases fail BY
// ASSERTION — never by an import or type error.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NodeRun } from "../../src/workload/noderun-schema.js";

import { buildResidencyStatus } from "../../src/residency/procedures.js";
import { router } from "../../src/router.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { saveNodeRun, shadowedNodeRunWarning } from "../../src/workload/noderun-store.js";

const originalEnv = { ...process.env };
let tmp = "";
let storePath = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-shadowed-noderun-"));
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

type ShadowedNodeRunEntry = { file: string; name: string; shadowedBy: string };

function buildStatus(options: {
  node: string;
  ownerNodeId?: string;
  shadowedNodeRuns?: ShadowedNodeRunEntry[];
}): unknown {
  return buildResidencyStatus({
    node: options.node,
    nodeRun: undefined,
    budgetGiB: 24,
    budgetSource: "computed",
    store: { path: storePath, present: false },
    servingNode: null,
    nowMs: 1_000_000,
    ...(options.ownerNodeId !== undefined ? { ownerNodeId: options.ownerNodeId } : {}),
    ...(options.shadowedNodeRuns !== undefined
      ? { shadowedNodeRuns: options.shadowedNodeRuns }
      : {}),
  } as unknown as Parameters<typeof buildResidencyStatus>[0]);
}

function shadowedWarningsOf(built: unknown): string[] | undefined {
  return (built as { shadowedNodeRunWarnings?: string[] }).shadowedNodeRunWarnings;
}

function validNodeRun(): NodeRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name: "gpu1", labels: {} },
    spec: {
      node: "gpu1",
      infra: [],
      residency: { minResidencySeconds: 60 },
    },
  };
}

const SHADOWED_TUNED_YAML = `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: gpu1
  labels: {}
spec:
  node: gpu1
  infra: []
  residency:
    minResidencySeconds: 600
`;

describe("residencyStatus shadowedNodeRunWarnings (#519)", () => {
  test("IN1: a shadowed entry becomes the noderun-store warning text, verbatim", () => {
    const built = buildStatus({
      node: "gpu1",
      shadowedNodeRuns: [{ file: "gpu1-tuned.yaml", name: "gpu1", shadowedBy: "gpu1.yaml" }],
    });

    expect(shadowedWarningsOf(built)).toEqual([
      shadowedNodeRunWarning({ file: "gpu1-tuned.yaml", name: "gpu1", shadowedBy: "gpu1.yaml" }),
    ]);
  });

  test("IN2: entries match by file stem and metadata.name; the report is code-unit ordered", () => {
    const built = buildStatus({
      node: "gpu1",
      shadowedNodeRuns: [
        { file: "z-dup.yaml", name: "gpu1", shadowedBy: "gpu1.yaml" },
        { file: "gpu1.yaml", name: "other", shadowedBy: "other.yaml" },
        { file: "a-dup.yaml", name: "gpu1", shadowedBy: "gpu1.yaml" },
        { file: "q.yaml", name: "other", shadowedBy: "other.yaml" },
      ],
    });

    const warnings = shadowedWarningsOf(built);

    expect(warnings).toHaveLength(3);
    expect(warnings).toEqual([
      shadowedNodeRunWarning({ file: "a-dup.yaml", name: "gpu1", shadowedBy: "gpu1.yaml" }),
      shadowedNodeRunWarning({ file: "gpu1.yaml", name: "other", shadowedBy: "other.yaml" }),
      shadowedNodeRunWarning({ file: "z-dup.yaml", name: "gpu1", shadowedBy: "gpu1.yaml" }),
    ]);
    expect((warnings ?? []).join("\n")).not.toContain("q.yaml");
  });

  test("IN3: an owner alias reports the owner's shadowed entries too", () => {
    const built = buildStatus({
      node: "gpu1-lan",
      ownerNodeId: "gpu1",
      shadowedNodeRuns: [{ file: "gpu1-tuned.yaml", name: "gpu1", shadowedBy: "gpu1.yaml" }],
    });

    const warnings = shadowedWarningsOf(built);

    expect(warnings).toHaveLength(1);
    expect(warnings).toEqual([
      shadowedNodeRunWarning({ file: "gpu1-tuned.yaml", name: "gpu1", shadowedBy: "gpu1.yaml" }),
    ]);
  });

  test("IN4 (guard): omitted or empty shadowedNodeRuns omits the warnings field", () => {
    const absent = buildStatus({ node: "gpu1" });
    const empty = buildStatus({ node: "gpu1", shadowedNodeRuns: [] });

    expect("shadowedNodeRunWarnings" in (absent as object)).toBe(false);
    expect("shadowedNodeRunWarnings" in (empty as object)).toBe(false);
  });

  test("IN5: the router selects the canonical file and reports the shadowed duplicate", async () => {
    saveNodeRun(validNodeRun(), tmp);
    writeFileSync(join(tmp, "gpu1-tuned.yaml"), SHADOWED_TUNED_YAML, "utf8");

    const res = await router.createCaller({}).residencyStatus({ node: "gpu1" });

    expect(res.nodeRun.present).toBe(true);
    expect(res.policy.present).toBe(true);
    expect(res.policy).toMatchObject({ residency: { minResidencySeconds: 60 } });
    expect(shadowedWarningsOf(res)).toEqual([
      shadowedNodeRunWarning({ file: "gpu1-tuned.yaml", name: "gpu1", shadowedBy: "gpu1.yaml" }),
    ]);
  });

  test("IN6 (guard): only the canonical file yields no shadowedNodeRunWarnings key", async () => {
    saveNodeRun(validNodeRun(), tmp);

    const res = await router.createCaller({}).residencyStatus({ node: "gpu1" });

    expect(res.nodeRun.present).toBe(true);
    expect("shadowedNodeRunWarnings" in res).toBe(false);
  });
});
