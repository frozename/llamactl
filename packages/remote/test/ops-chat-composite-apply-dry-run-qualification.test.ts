// Part of #518: Ops Chat composite.apply dry run flags experimental and degraded workload rels
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { type Caller, dispatchOpsChatTool } from "../src/ops-chat/dispatch.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";
const MANIFEST_YAML = "kind: Composite\n";

const originalEnv = { ...process.env };
let root = "";
let runtimeDir = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-composite-apply-qualification-"));
  runtimeDir = join(root, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: join(root, "dev"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(root, "preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(root, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(root, "curated-models.tsv"),
    LLAMACTL_OPS_CHAT_AUDIT: join(root, "ops-chat", "audit.jsonl"),
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMACTL_WORKLOADS_DIR: join(root, "workloads"),
    LLAMACTL_CONFIG: join(root, "config-missing"),
  });
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  rmSync(root, { recursive: true, force: true });
  root = "";
  runtimeDir = "";
});

type RecordedCall = { method: string; input: unknown };
type CompositeWorkload = {
  node: string;
  target: { kind: "rel" | "alias"; value: string };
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
  value: string,
  kind: "rel" | "alias" = "rel",
): CompositeWorkload {
  return { node, target: { kind, value } };
}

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

function qualificationLine(rel: string, stage: string): string {
  return [rel, "pin", stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(root, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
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

describe("Ops Chat composite.apply dry-run workloadQualificationStages", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);

    expect(entry).toBeDefined();
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("R1: flags a dry-run workload targeting the builtin experimental rel", async () => {
    const reply = dryRunResult([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [
        { name: "gpu1", rel: EXP_REL, qualificationStage: "experimental" },
      ],
    });
    expectCompositeApplyCall(calls, true);
  });

  test("R2: flags a dry-run workload whose rel is pinned degraded", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    const reply = dryRunResult([compositeWorkload("gpu2", "acme/deg.gguf")]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [
        { name: "gpu2", rel: "acme/deg.gguf", qualificationStage: "degraded" },
      ],
    });
    expectCompositeApplyCall(calls, true);
  });

  test("R3: a degraded pin wins over the builtin experimental stage", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "degraded")]);
    const reply = dryRunResult([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [{ name: "gpu1", rel: EXP_REL, qualificationStage: "degraded" }],
    });
    expectCompositeApplyCall(calls, true);
  });

  test("R4: flags only experimental and degraded rels in manifest order", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    const reply = dryRunResult([
      compositeWorkload("n1", "acme/plain.gguf"),
      compositeWorkload("n2", EXP_REL),
      compositeWorkload("n3", "acme/deg.gguf"),
    ]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [
        { name: "n2", rel: EXP_REL, qualificationStage: "experimental" },
        { name: "n3", rel: "acme/deg.gguf", qualificationStage: "degraded" },
      ],
    });
    expectCompositeApplyCall(calls, true);
  });

  test("G1: a validated pin keeps the exact pass-through reply shape", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "validated")]);
    const reply = dryRunResult([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(
      Object.hasOwn(res.result as Record<string, unknown>, "workloadQualificationStages"),
    ).toBe(false);
    expectCompositeApplyCall(calls, true);
  });

  test("G2: an alias target is not flagged even when its value is a catalog rel", async () => {
    const reply = dryRunResult([compositeWorkload("gpu1", EXP_REL, "alias")]);

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(
      Object.hasOwn(res.result as Record<string, unknown>, "workloadQualificationStages"),
    ).toBe(false);
    expectCompositeApplyCall(calls, true);
  });

  test("G3: the wet run leaves the compositeApply result untouched", async () => {
    const reply = { ok: true, name: "stack" };

    const { res, calls } = await dispatchCompositeApply(reply, false);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(
      Object.hasOwn(res.result as Record<string, unknown>, "workloadQualificationStages"),
    ).toBe(false);
    expectCompositeApplyCall(calls, false);
  });

  test("G4: a dry-run reply whose manifest has no spec passes through unchanged", async () => {
    const reply = {
      dryRun: true,
      manifest: { apiVersion: "llamactl/v1", kind: "Composite" },
      order: [],
      impliedEdges: [],
    };

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expectCompositeApplyCall(calls, true);
  });

  test("G5: a wet run never flags rels even when the reply looks like a dry run", async () => {
    const reply = dryRunResult([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeApply(reply, false);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(
      Object.hasOwn(res.result as Record<string, unknown>, "workloadQualificationStages"),
    ).toBe(false);
    expectCompositeApplyCall(calls, false);
  });

  test("G6: a dry run whose reply is not marked dryRun passes through unchanged", async () => {
    const reply = { ...dryRunResult([compositeWorkload("gpu1", EXP_REL)]), dryRun: false };

    const { res, calls } = await dispatchCompositeApply(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(
      Object.hasOwn(res.result as Record<string, unknown>, "workloadQualificationStages"),
    ).toBe(false);
    expectCompositeApplyCall(calls, true);
  });
});
