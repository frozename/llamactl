// Part of #518: Ops Chat composite.get flags experimental and degraded workload rels
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { type Caller, dispatchOpsChatTool } from "../src/ops-chat/dispatch.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";

const originalEnv = { ...process.env };
let root = "";
let runtimeDir = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-composite-get-qualification-"));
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

type StoredComposite = {
  apiVersion: "llamactl/v1";
  kind: "Composite";
  metadata: { name: string };
  spec: {
    services: unknown[];
    workloads: unknown[];
    ragNodes: unknown[];
    gateways: unknown[];
    pipelines: unknown[];
  };
  status: {
    phase: "Ready";
    appliedAt: string;
    components: unknown[];
  };
};

function storedComposite(workloads: readonly unknown[]): StoredComposite {
  return {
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
    status: { phase: "Ready", appliedAt: "2026-01-01T00:00:00Z", components: [] },
  };
}

function qualificationLine(rel: string, stage: string): string {
  return [rel, "pin", stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(root, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

async function dispatchCompositeGet(
  reply: unknown,
): Promise<{ res: Awaited<ReturnType<typeof dispatchOpsChatTool>>; calls: RecordedCall[] }> {
  const calls: RecordedCall[] = [];
  const caller = makeFakeCaller({ compositeGet: reply }, calls);
  const res = await dispatchOpsChatTool(caller, {
    name: "llamactl.composite.get",
    arguments: { name: "stack" },
    dryRun: false,
  });
  return { res, calls };
}

function expectGetCall(calls: RecordedCall[]): void {
  expect(calls).toEqual([{ method: "compositeGet", input: { name: "stack" } }]);
}

describe("Ops Chat composite.get workloadQualificationStages", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);

    expect(entry).toBeDefined();
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("R1: flags a stored workload targeting the builtin experimental rel", async () => {
    const reply = storedComposite([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeGet(reply);

    expect(res.ok).toBe(true);
    expect(res.tier).toBe("read");
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [
        { name: "gpu1", rel: EXP_REL, qualificationStage: "experimental" },
      ],
    });
    expectGetCall(calls);
  });

  test("R2: flags a stored workload whose rel is pinned degraded", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    const reply = storedComposite([compositeWorkload("gpu2", "acme/deg.gguf")]);

    const { res, calls } = await dispatchCompositeGet(reply);

    expect(res.ok).toBe(true);
    expect(res.tier).toBe("read");
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [
        { name: "gpu2", rel: "acme/deg.gguf", qualificationStage: "degraded" },
      ],
    });
    expectGetCall(calls);
  });

  test("R3: a degraded pin wins over the builtin experimental stage", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "degraded")]);
    const reply = storedComposite([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeGet(reply);

    expect(res.ok).toBe(true);
    expect(res.tier).toBe("read");
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [{ name: "gpu1", rel: EXP_REL, qualificationStage: "degraded" }],
    });
    expectGetCall(calls);
  });

  test("R4: flags only experimental and degraded rels in manifest order", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    const reply = storedComposite([
      compositeWorkload("n1", "acme/plain.gguf"),
      compositeWorkload("n2", EXP_REL),
      compositeWorkload("n3", "acme/deg.gguf"),
    ]);

    const { res, calls } = await dispatchCompositeGet(reply);

    expect(res.ok).toBe(true);
    expect(res.tier).toBe("read");
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [
        { name: "n2", rel: EXP_REL, qualificationStage: "experimental" },
        { name: "n3", rel: "acme/deg.gguf", qualificationStage: "degraded" },
      ],
    });
    expectGetCall(calls);
  });

  test("G1: a validated pin keeps the exact pass-through reply shape", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "validated")]);
    const reply = storedComposite([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeGet(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(
      Object.hasOwn(res.result as Record<string, unknown>, "workloadQualificationStages"),
    ).toBe(false);
    expectGetCall(calls);
  });

  test("G2: an alias target is not flagged even when its value is a catalog rel", async () => {
    const reply = storedComposite([compositeWorkload("gpu1", EXP_REL, "alias")]);

    const { res, calls } = await dispatchCompositeGet(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(
      Object.hasOwn(res.result as Record<string, unknown>, "workloadQualificationStages"),
    ).toBe(false);
    expectGetCall(calls);
  });

  test("G3: an absent composite returns null unchanged", async () => {
    const { res, calls } = await dispatchCompositeGet(null);

    expect(res.ok).toBe(true);
    expect(res.result).toBeNull();
    expectGetCall(calls);
  });

  test("G4: a composite reply with no spec passes through unchanged", async () => {
    const reply = {
      apiVersion: "llamactl/v1",
      kind: "Composite",
      metadata: { name: "stack" },
    };

    const { res, calls } = await dispatchCompositeGet(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(
      Object.hasOwn(res.result as Record<string, unknown>, "workloadQualificationStages"),
    ).toBe(false);
    expectGetCall(calls);
  });

  test("G5: malformed workload entries pass through unchanged", async () => {
    const reply = storedComposite([null, { node: 7, target: { kind: "rel", value: EXP_REL } }]);

    const { res, calls } = await dispatchCompositeGet(reply);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(
      Object.hasOwn(res.result as Record<string, unknown>, "workloadQualificationStages"),
    ).toBe(false);
    expectGetCall(calls);
  });
});
