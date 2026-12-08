// Part of #519: Ops Chat composite.apply dry-run NodeRun knob warnings
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { type Caller, dispatchOpsChatTool } from "../src/ops-chat/dispatch.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import {
  nodeRunInertKnobWarnings,
  nodeRunKnobScopeMismatch,
} from "../src/workload/noderun-schema.js";
import { parseNodeRun } from "../src/workload/noderun-store.js";

const MANIFEST_YAML = "kind: Composite\n";
const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";

const originalEnv = { ...process.env };
let root = "";
let workloadsDir = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-composite-apply-knobs-"));
  workloadsDir = join(root, "workloads");
  mkdirSync(workloadsDir, { recursive: true });
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: join(root, "dev"),
    LOCAL_AI_RUNTIME_DIR: join(root, "runtime"),
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(root, "preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(root, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(root, "curated-models.tsv"),
    LLAMACTL_OPS_CHAT_AUDIT: join(root, "ops-chat", "audit.jsonl"),
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMACTL_CONFIG: join(root, "config-missing"),
  });
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  rmSync(root, { recursive: true, force: true });
  root = "";
  workloadsDir = "";
});

type RecordedCall = { method: string; input: unknown };

type CompositeWorkload = {
  node: string;
  enabled?: boolean;
  gateway?: boolean;
  target: { kind: "alias" | "rel"; value: string };
};

type DryRunReply = {
  dryRun: true;
  manifest: {
    apiVersion: string;
    kind: string;
    metadata: { name: string };
    spec: {
      services: unknown[];
      workloads: CompositeWorkload[];
      ragNodes: unknown[];
      gateways: unknown[];
      pipelines: unknown[];
    };
  };
  order: unknown[];
  impliedEdges: unknown[];
};

function makeFakeCaller(handlers: Record<string, unknown>, calls: RecordedCall[]): Caller {
  const stubs: Record<string, (input: unknown) => Promise<unknown>> = {};
  for (const [method, reply] of Object.entries(handlers)) {
    stubs[method] = async (input: unknown): Promise<unknown> => {
      await Promise.resolve();
      calls.push({ method, input });
      return reply;
    };
  }
  return { ...stubs } as unknown as Caller;
}

function compositeWorkload(
  node: string,
  options: { enabled?: boolean; gateway?: boolean; rel?: string } = {},
): CompositeWorkload {
  return {
    node,
    target:
      options.rel !== undefined
        ? { kind: "rel", value: options.rel }
        : { kind: "alias", value: "plain" },
    ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
    ...(options.gateway !== undefined ? { gateway: options.gateway } : {}),
  };
}

function dryRunResult(workloads: readonly CompositeWorkload[]): DryRunReply {
  return {
    dryRun: true,
    manifest: {
      apiVersion: "llamactl/v1",
      kind: "Composite",
      metadata: { name: "stack" },
      spec: {
        services: [],
        workloads: [...workloads],
        ragNodes: [],
        gateways: [],
        pipelines: [],
      },
    },
    order: [],
    impliedEdges: [],
  };
}

function nodeRunYaml(
  name: string,
  node: string,
  knobs: { memoryGiB?: number; safetyMarginRatio?: number } = {},
): string {
  const lines = [
    "apiVersion: llamactl/v1",
    "kind: NodeRun",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    `  node: ${node}`,
  ];
  if (knobs.memoryGiB !== undefined) {
    lines.push("  budget:", `    memoryGiB: ${String(knobs.memoryGiB)}`);
  }
  if (knobs.safetyMarginRatio !== undefined) {
    lines.push("  residency:", `    safetyMarginRatio: ${String(knobs.safetyMarginRatio)}`);
  }
  lines.push("");
  return lines.join("\n");
}

function writeNodeRun(yaml: string): void {
  const name = parseNodeRun(yaml).metadata.name;
  writeFileSync(join(workloadsDir, `${name}.yaml`), yaml, "utf8");
}

async function dispatchCompositeApply(
  reply: unknown,
  dryRun = true,
): Promise<{ res: Awaited<ReturnType<typeof dispatchOpsChatTool>>; calls: RecordedCall[] }> {
  const calls: RecordedCall[] = [];
  const caller = makeFakeCaller({ compositeApply: reply }, calls);
  const res = await dispatchOpsChatTool(caller, {
    name: "llamactl.composite.apply",
    arguments: { manifestYaml: MANIFEST_YAML },
    dryRun,
  });
  return { res, calls };
}

function expectCompositeApplyCall(calls: RecordedCall[], dryRun: boolean): void {
  expect(calls).toEqual([
    { method: "compositeApply", input: { manifestYaml: MANIFEST_YAML, dryRun } },
  ]);
}

function inertNodeRun(name: string): { yaml: string; warnings: string[] } {
  const yaml = nodeRunYaml(name, name, { memoryGiB: 40, safetyMarginRatio: 0.6 });
  const warnings = nodeRunInertKnobWarnings(parseNodeRun(yaml));
  if (warnings.length === 0) throw new Error(`inert NodeRun fixture '${name}' produced no warning`);
  return { yaml, warnings };
}

function misScopedNodeRun(name: string): { yaml: string; warning: string } {
  const yaml = nodeRunYaml(name, "gpu1", { safetyMarginRatio: 0.6 });
  const warning = nodeRunKnobScopeMismatch(parseNodeRun(yaml));
  if (warning === null) throw new Error("mis-scoped NodeRun fixture produced no warning");
  return { yaml, warning };
}

describe("Ops Chat composite.apply dry-run NodeRun knob warnings", () => {
  test("R1: an enabled workload on gpu1 carries inert-knob warnings for the gpu1 NodeRun", async () => {
    const nodeRun = inertNodeRun("gpu1");
    writeNodeRun(nodeRun.yaml);
    const reply = dryRunResult([compositeWorkload("gpu1")]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ ...reply, inertKnobWarnings: nodeRun.warnings });
    expectCompositeApplyCall(calls, true);
  });

  test("R2: a workload on gpu1 carries knob-scope warnings for a mis-scoped NodeRun", async () => {
    const nodeRun = misScopedNodeRun("gpu1-knobs");
    writeNodeRun(nodeRun.yaml);
    const reply = dryRunResult([compositeWorkload("gpu1")]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ ...reply, knobScopeWarnings: [nodeRun.warning] });
    expectCompositeApplyCall(calls, true);
  });

  test("R3: knob-scope warnings precede inert-knob warnings after the reply keys", async () => {
    const inert = inertNodeRun("gpu1");
    const scoped = misScopedNodeRun("gpu1-knobs");
    writeNodeRun(inert.yaml);
    writeNodeRun(scoped.yaml);
    const reply = dryRunResult([compositeWorkload("gpu1")]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      knobScopeWarnings: [scoped.warning],
      inertKnobWarnings: inert.warnings,
    });
    expect(Object.keys(res.result as Record<string, unknown>)).toEqual([
      ...Object.keys(reply),
      "knobScopeWarnings",
      "inertKnobWarnings",
    ]);
    expectCompositeApplyCall(calls, true);
  });

  test("R4: knob-scope warnings list each NodeRun once, sorted by metadata.name", async () => {
    const zz = misScopedNodeRun("zz-knobs");
    const gpu2 = misScopedNodeRun("gpu2");
    writeNodeRun(zz.yaml);
    writeNodeRun(gpu2.yaml);
    const reply = dryRunResult([compositeWorkload("gpu1"), compositeWorkload("gpu2")]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ ...reply, knobScopeWarnings: [gpu2.warning, zz.warning] });
    expectCompositeApplyCall(calls, true);
  });

  test("R4b: knob-scope warnings are sorted by metadata.name, not by workload node order", async () => {
    const zz = misScopedNodeRun("zz-knobs");
    const gpu2 = misScopedNodeRun("gpu2");
    writeNodeRun(zz.yaml);
    writeNodeRun(gpu2.yaml);
    const reply = dryRunResult([compositeWorkload("zz-knobs"), compositeWorkload("gpu2")]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ ...reply, knobScopeWarnings: [gpu2.warning, zz.warning] });
    expectCompositeApplyCall(calls, true);
  });

  test("R5: inert-knob warnings are selected by metadata.name and sorted", async () => {
    const zz = inertNodeRun("zz");
    const aa = inertNodeRun("aa");
    writeNodeRun(zz.yaml);
    writeNodeRun(aa.yaml);
    const reply = dryRunResult([compositeWorkload("zz"), compositeWorkload("aa")]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      inertKnobWarnings: [...aa.warnings, ...zz.warnings],
    });
    expectCompositeApplyCall(calls, true);
  });

  test("R6: the inert NodeRun is selected by metadata.name, not spec.node", async () => {
    const yaml = nodeRunYaml("aa-gpu1", "gpu1", { memoryGiB: 40, safetyMarginRatio: 0.6 });
    const nodeRun = parseNodeRun(yaml);
    const warning = nodeRunKnobScopeMismatch(nodeRun);
    if (warning === null) throw new Error("aa-gpu1 fixture produced no knob-scope warning");
    expect(nodeRunInertKnobWarnings(nodeRun).length).toBeGreaterThan(0);
    writeNodeRun(yaml);
    const reply = dryRunResult([compositeWorkload("gpu1")]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ ...reply, knobScopeWarnings: [warning] });
    expect(res.result as Record<string, unknown>).not.toHaveProperty("inertKnobWarnings");
    expectCompositeApplyCall(calls, true);
  });

  test("G1: a disabled, gateway or auto workload keeps the reply by identity", async () => {
    writeNodeRun(inertNodeRun("gpu1").yaml);
    writeNodeRun(misScopedNodeRun("gpu1-knobs").yaml);
    writeNodeRun(inertNodeRun("auto").yaml);
    const workloads = [
      compositeWorkload("gpu1", { enabled: false }),
      compositeWorkload("gpu1", { gateway: true }),
      compositeWorkload("auto"),
    ];

    for (const workload of workloads) {
      const reply = dryRunResult([workload]);
      const { res, calls } = await dispatchCompositeApply(reply);

      expect(res.ok).toBe(true);
      expect(res.result).toBe(reply);
      expectCompositeApplyCall(calls, true);
    }
  });

  test("R7: knob warnings precede workloadQualificationStages", async () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    expect(entry?.qualification?.stage).toBe("experimental");
    const inert = inertNodeRun("gpu1");
    writeNodeRun(inert.yaml);
    const reply = dryRunResult([compositeWorkload("gpu1", { rel: EXP_REL })]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      inertKnobWarnings: inert.warnings,
      workloadQualificationStages: [
        { name: "gpu1", rel: EXP_REL, qualificationStage: "experimental" },
      ],
    });
    expect(Object.keys(res.result as Record<string, unknown>)).toEqual([
      ...Object.keys(reply),
      "inertKnobWarnings",
      "workloadQualificationStages",
    ]);
    expectCompositeApplyCall(calls, true);
  });

  test("G2: a wet run passes the compositeApply result through verbatim", async () => {
    writeNodeRun(inertNodeRun("gpu1").yaml);
    writeNodeRun(misScopedNodeRun("gpu1-knobs").yaml);
    const reply = { ok: true, name: "stack" };

    const { res, calls } = await dispatchCompositeApply(reply, false);

    expect(res.ok).toBe(true);
    expect(res.result).toBe(reply);
    expect(res.result as Record<string, unknown>).not.toHaveProperty("knobScopeWarnings");
    expect(res.result as Record<string, unknown>).not.toHaveProperty("inertKnobWarnings");
    expectCompositeApplyCall(calls, false);
  });

  test("G3: an unreadable NodeRun store keeps the reply unchanged", async () => {
    const file = join(root, "workloads-file");
    writeFileSync(file, "not a directory\n", "utf8");
    process.env["LLAMACTL_WORKLOADS_DIR"] = file;
    const reply = dryRunResult([compositeWorkload("gpu1")]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual(reply);
    expectCompositeApplyCall(calls, true);
  });

  test("G4: a reply without a manifest or without spec.workloads is unchanged", async () => {
    writeNodeRun(inertNodeRun("gpu1").yaml);
    const noManifest = { dryRun: true, order: [], impliedEdges: [] };
    const noSpec = {
      dryRun: true,
      manifest: { apiVersion: "llamactl/v1", kind: "Composite", metadata: { name: "stack" } },
      order: [],
      impliedEdges: [],
    };

    for (const reply of [noManifest, noSpec]) {
      const { res, calls } = await dispatchCompositeApply(reply);

      expect(res.ok).toBe(true);
      expect(res.result).toEqual(reply);
      expectCompositeApplyCall(calls, true);
    }
  });
});
