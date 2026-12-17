// Part of #519: Ops Chat workload.apply dry-run NodeRun knob warnings
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Caller, dispatchOpsChatTool } from "../src/ops-chat/dispatch.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import {
  nodeRunInertKnobWarnings,
  nodeRunKnobScopeMismatch,
} from "../src/workload/noderun-schema.js";
import { parseNodeRun } from "../src/workload/noderun-store.js";

const originalEnv = { ...process.env };
let root = "";
let workloadsDir = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-workload-apply-knobs-"));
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

function modelRunYaml(
  name: string,
  node: string,
  options: { enabled?: boolean; gateway?: boolean } = {},
): string {
  const lines = [
    "apiVersion: llamactl/v1",
    "kind: ModelRun",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    `  node: ${node}`,
  ];
  if (options.enabled !== undefined) lines.push(`  enabled: ${String(options.enabled)}`);
  if (options.gateway !== undefined) lines.push(`  gateway: ${String(options.gateway)}`);
  lines.push("  target:", "    kind: rel", "    value: acme/plain.gguf", "");
  return lines.join("\n");
}

function modelHostYaml(name: string, node: string): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelHost",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    "  engine: llamacpp",
    `  node: ${node}`,
    "  enabled: true",
    "  binary: llama-server",
    "  endpoint:",
    "    host: 127.0.0.1",
    "    port: 8080",
    "  hostedModels:",
    "    - rel: acme/plain.gguf",
    "",
  ].join("\n");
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

async function dispatchApply(
  yaml: string,
  dryRun = true,
  handlers: Record<string, unknown> = {},
): Promise<{ res: Awaited<ReturnType<typeof dispatchOpsChatTool>>; calls: RecordedCall[] }> {
  const calls: RecordedCall[] = [];
  const caller = makeFakeCaller(handlers, calls);
  const res = await dispatchOpsChatTool(caller, {
    name: "llamactl.workload.apply",
    arguments: { yaml },
    dryRun,
  });
  return { res, calls };
}

function expectPlainPreview(result: unknown, yaml: string): void {
  expect(result).toEqual({ dryRun: true, wouldApply: { bytes: yaml.length } });
}

function inertNodeRun(): { yaml: string; warnings: string[] } {
  const yaml = nodeRunYaml("gpu1", "gpu1", { memoryGiB: 40, safetyMarginRatio: 0.6 });
  return { yaml, warnings: nodeRunInertKnobWarnings(parseNodeRun(yaml)) };
}

function misScopedNodeRun(name: string): { yaml: string; warning: string } {
  const yaml = nodeRunYaml(name, "gpu1", { safetyMarginRatio: 0.6 });
  const warning = nodeRunKnobScopeMismatch(parseNodeRun(yaml));
  if (warning === null) throw new Error("mis-scoped NodeRun fixture produced no warning");
  return { yaml, warning };
}

describe("Ops Chat workload.apply dry-run NodeRun knob warnings", () => {
  test("R1: an enabled ModelRun carries inert-knob warnings for its matching NodeRun", async () => {
    const nodeRun = inertNodeRun();
    writeNodeRun(nodeRun.yaml);
    const yaml = modelRunYaml("wl-inert", "gpu1");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      dryRun: true,
      wouldApply: { bytes: yaml.length },
      inertKnobWarnings: nodeRun.warnings,
    });
    expect(calls).toEqual([]);
  });

  test("R2: an enabled ModelRun carries knob-scope warnings for a mis-scoped NodeRun", async () => {
    const nodeRun = misScopedNodeRun("gpu1-knobs");
    writeNodeRun(nodeRun.yaml);
    const yaml = modelRunYaml("wl-scope", "gpu1");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      dryRun: true,
      wouldApply: { bytes: yaml.length },
      knobScopeWarnings: [nodeRun.warning],
    });
    expect(calls).toEqual([]);
  });

  test("R3: knob-scope warnings precede inert-knob warnings in the result", async () => {
    const inert = inertNodeRun();
    const scoped = misScopedNodeRun("gpu1-knobs");
    writeNodeRun(inert.yaml);
    writeNodeRun(scoped.yaml);
    const yaml = modelRunYaml("wl-both", "gpu1");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      dryRun: true,
      wouldApply: { bytes: yaml.length },
      knobScopeWarnings: [scoped.warning],
      inertKnobWarnings: inert.warnings,
    });
    expect(Object.keys(res.result as Record<string, unknown>)).toEqual([
      "dryRun",
      "wouldApply",
      "knobScopeWarnings",
      "inertKnobWarnings",
    ]);
    expect(calls).toEqual([]);
  });

  test("R4: an enabled ModelHost counts for inert-knob warnings", async () => {
    const nodeRun = inertNodeRun();
    writeNodeRun(nodeRun.yaml);
    const yaml = modelHostYaml("host-inert", "gpu1");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      dryRun: true,
      wouldApply: { bytes: yaml.length },
      inertKnobWarnings: nodeRun.warnings,
    });
    expect(calls).toEqual([]);
  });

  test("R5: knob-scope warnings are sorted by NodeRun metadata.name", async () => {
    const zz = misScopedNodeRun("zz-knobs");
    const aa = misScopedNodeRun("aa-knobs");
    writeNodeRun(zz.yaml);
    writeNodeRun(aa.yaml);
    const yaml = modelRunYaml("wl-sorted", "gpu1");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      dryRun: true,
      wouldApply: { bytes: yaml.length },
      knobScopeWarnings: [aa.warning, zz.warning],
    });
    expect(calls).toEqual([]);
  });

  test("R6: the inert NodeRun is selected by metadata.name, not spec.node", async () => {
    const yaml6 = nodeRunYaml("aa-gpu1", "gpu1", { memoryGiB: 40, safetyMarginRatio: 0.6 });
    const nodeRun = parseNodeRun(yaml6);
    const warning = nodeRunKnobScopeMismatch(nodeRun);
    if (warning === null) throw new Error("aa-gpu1 fixture produced no knob-scope warning");
    expect(nodeRunInertKnobWarnings(nodeRun).length).toBeGreaterThan(0);
    writeNodeRun(yaml6);
    const yaml = modelRunYaml("wl-by-name", "gpu1");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      dryRun: true,
      wouldApply: { bytes: yaml.length },
      knobScopeWarnings: [warning],
    });
    expect(res.result as Record<string, unknown>).not.toHaveProperty("inertKnobWarnings");
    expect(calls).toEqual([]);
  });

  test("G0: a NodeRun or unknown-kind manifest keeps the exact base preview shape", async () => {
    writeNodeRun(inertNodeRun().yaml);
    writeNodeRun(misScopedNodeRun("gpu1-knobs").yaml);
    const nodeRunManifest = nodeRunYaml("gpu1-applied", "gpu1");
    const unknownKind = [
      "apiVersion: llamactl/v1",
      "kind: Widget",
      "metadata:",
      "  name: wl-widget",
      "spec:",
      "  node: gpu1",
      "",
    ].join("\n");

    for (const yaml of [nodeRunManifest, unknownKind]) {
      const { res, calls } = await dispatchApply(yaml);

      expect(res.ok).toBe(true);
      expectPlainPreview(res.result, yaml);
      expect(calls).toEqual([]);
    }
  });

  test("G1: a disabled ModelRun keeps the exact base preview shape", async () => {
    const inert = inertNodeRun();
    const scoped = misScopedNodeRun("gpu1-knobs");
    writeNodeRun(inert.yaml);
    writeNodeRun(scoped.yaml);
    const yaml = modelRunYaml("wl-disabled", "gpu1", { enabled: false });

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expectPlainPreview(res.result, yaml);
    expect(calls).toEqual([]);
  });

  test("G2: a gateway ModelRun keeps the exact base preview shape", async () => {
    const inert = inertNodeRun();
    const scoped = misScopedNodeRun("gpu1-knobs");
    writeNodeRun(inert.yaml);
    writeNodeRun(scoped.yaml);
    const yaml = modelRunYaml("wl-gateway", "gpu1", { gateway: true });

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expectPlainPreview(res.result, yaml);
    expect(calls).toEqual([]);
  });

  test("G3: a ModelRun whose node has no matching NodeRun keeps the exact base preview shape", async () => {
    writeNodeRun(inertNodeRun().yaml);
    writeNodeRun(misScopedNodeRun("gpu1-knobs").yaml);
    const yaml = modelRunYaml("wl-other", "other");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expectPlainPreview(res.result, yaml);
    expect(calls).toEqual([]);
  });

  test("G4: an unreadable NodeRun store keeps the exact base preview shape", async () => {
    const file = join(root, "workloads-file");
    writeFileSync(file, "not a directory\n", "utf8");
    process.env["LLAMACTL_WORKLOADS_DIR"] = file;
    const yaml = modelRunYaml("wl-unreadable", "gpu1");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    expectPlainPreview(res.result, yaml);
    expect(calls).toEqual([]);
  });

  test("G5: unparseable YAML keeps the exact base preview shape", async () => {
    writeNodeRun(inertNodeRun().yaml);
    const yaml = "a: [";

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expectPlainPreview(res.result, yaml);
    expect(calls).toEqual([]);
  });

  test("G6: the wet path calls workloadApply once and leaves its result untouched", async () => {
    writeNodeRun(inertNodeRun().yaml);
    const yaml = modelRunYaml("wl-wet", "gpu1");
    const reply = { action: "started", name: "wl-wet", node: "gpu1" };

    const { res, calls } = await dispatchApply(yaml, false, { workloadApply: reply });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(calls).toEqual([{ method: "workloadApply", input: { yaml } }]);
  });
});
