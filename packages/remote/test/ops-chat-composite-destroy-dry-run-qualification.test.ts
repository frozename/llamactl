// Part of #518: Ops Chat composite.destroy dry run flags experimental and degraded workload rels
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
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-composite-destroy-qualification-"));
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
// A fixed reply, or a function of the input that returns (or resolves to) one.
type FakeHandler = unknown;

function makeFakeCaller(handlers: Record<string, FakeHandler>, calls: RecordedCall[]): Caller {
  const stubs: Record<string, (input: unknown) => Promise<unknown>> = {};
  for (const [method, handler] of Object.entries(handlers)) {
    stubs[method] = async (input: unknown): Promise<unknown> => {
      await Promise.resolve();
      calls.push({ method, input });
      if (typeof handler === "function") {
        return await (handler as (input: unknown) => unknown)(input);
      }
      return handler;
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

function dryRunDestroyReply(): {
  dryRun: true;
  name: string;
  wouldRemove: unknown[];
  wouldPurgeVolumes: false;
} {
  return { dryRun: true, name: "stack", wouldRemove: [], wouldPurgeVolumes: false };
}

function storedManifest(workloads: readonly CompositeWorkload[]): {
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
} {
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
  };
}

function qualificationLine(rel: string, stage: string): string {
  return [rel, "pin", stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(root, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

async function dispatchCompositeDestroy(
  reply: unknown,
  manifest: FakeHandler,
  dryRun = true,
  extraArguments: Record<string, unknown> = {},
): Promise<{ res: Awaited<ReturnType<typeof dispatchOpsChatTool>>; calls: RecordedCall[] }> {
  const calls: RecordedCall[] = [];
  const caller = makeFakeCaller({ compositeDestroy: reply, compositeGet: manifest }, calls);
  const res = await dispatchOpsChatTool(caller, {
    name: "llamactl.composite.destroy",
    arguments: { name: "stack", ...extraArguments },
    dryRun,
  });
  return { res, calls };
}

function expectDestroyThenGet(calls: RecordedCall[], dryRun: boolean, purgeVolumes = false): void {
  expect(calls).toEqual([
    { method: "compositeDestroy", input: { name: "stack", dryRun, purgeVolumes } },
    { method: "compositeGet", input: { name: "stack" } },
  ]);
}

function expectOnlyDestroy(calls: RecordedCall[], dryRun: boolean): void {
  expect(calls).toEqual([
    { method: "compositeDestroy", input: { name: "stack", dryRun, purgeVolumes: false } },
  ]);
}

function expectNoQualificationStages(result: unknown): void {
  expect(Object.hasOwn(result as Record<string, unknown>, "workloadQualificationStages")).toBe(
    false,
  );
}

describe("Ops Chat composite.destroy dry-run workloadQualificationStages", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);

    expect(entry).toBeDefined();
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("R1: flags a stored dry-run workload targeting the builtin experimental rel", async () => {
    const reply = dryRunDestroyReply();
    const manifest = storedManifest([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeDestroy(reply, manifest);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [
        { name: "gpu1", rel: EXP_REL, qualificationStage: "experimental" },
      ],
    });
    expectDestroyThenGet(calls, true);
  });

  test("R2: flags a stored dry-run workload whose rel is pinned degraded", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    const reply = dryRunDestroyReply();
    const manifest = storedManifest([compositeWorkload("gpu2", "acme/deg.gguf")]);

    const { res, calls } = await dispatchCompositeDestroy(reply, manifest);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [
        { name: "gpu2", rel: "acme/deg.gguf", qualificationStage: "degraded" },
      ],
    });
    expectDestroyThenGet(calls, true);
  });

  test("R3: a degraded pin wins over the builtin experimental stage", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "degraded")]);
    const reply = dryRunDestroyReply();
    const manifest = storedManifest([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeDestroy(reply, manifest);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [{ name: "gpu1", rel: EXP_REL, qualificationStage: "degraded" }],
    });
    expectDestroyThenGet(calls, true);
  });

  test("R4: flags only experimental and degraded rels in manifest order", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    const reply = dryRunDestroyReply();
    const manifest = storedManifest([
      compositeWorkload("n1", "acme/plain.gguf"),
      compositeWorkload("n2", EXP_REL),
      compositeWorkload("n3", "acme/deg.gguf"),
    ]);

    const { res, calls } = await dispatchCompositeDestroy(reply, manifest);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [
        { name: "n2", rel: EXP_REL, qualificationStage: "experimental" },
        { name: "n3", rel: "acme/deg.gguf", qualificationStage: "degraded" },
      ],
    });
    expectDestroyThenGet(calls, true);
  });

  test("R5: purgeVolumes is forwarded and experimental rels are still flagged", async () => {
    const reply = dryRunDestroyReply();
    const manifest = storedManifest([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeDestroy(reply, manifest, true, {
      purgeVolumes: true,
    });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      ...reply,
      workloadQualificationStages: [
        { name: "gpu1", rel: EXP_REL, qualificationStage: "experimental" },
      ],
    });
    expectDestroyThenGet(calls, true, true);
  });

  test("G1: a validated pin keeps the exact pass-through reply shape", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "validated")]);
    const reply = dryRunDestroyReply();
    const manifest = storedManifest([compositeWorkload("gpu1", EXP_REL)]);

    const { res } = await dispatchCompositeDestroy(reply, manifest);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expectNoQualificationStages(res.result);
  });

  test("G2: an alias target is not flagged even when its value is a catalog rel", async () => {
    const reply = dryRunDestroyReply();
    const manifest = storedManifest([compositeWorkload("gpu1", EXP_REL, "alias")]);

    const { res } = await dispatchCompositeDestroy(reply, manifest);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expectNoQualificationStages(res.result);
  });

  test("G3: the wet run leaves the compositeDestroy result untouched", async () => {
    const reply = {
      dryRun: false,
      ok: true,
      removed: [],
      errors: [],
      purgedVolumes: false,
      manifestPreserved: false,
    };
    const manifest = storedManifest([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeDestroy(reply, manifest, false);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expectNoQualificationStages(res.result);
    expectOnlyDestroy(calls, false);
  });

  test("G4: a dry-run reply not marked dryRun passes through unchanged", async () => {
    const reply = { ...dryRunDestroyReply(), dryRun: false };
    const manifest = storedManifest([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeDestroy(reply, manifest);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expectNoQualificationStages(res.result);
    expectOnlyDestroy(calls, true);
  });

  test("G5: a missing stored manifest leaves the dry-run reply unchanged", async () => {
    const reply = dryRunDestroyReply();

    const { res } = await dispatchCompositeDestroy(reply, null);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expectNoQualificationStages(res.result);
  });

  test("G6: a compositeGet failure leaves the dry-run reply unchanged", async () => {
    const reply = dryRunDestroyReply();
    const manifest = (): never => {
      throw new Error("boom");
    };

    const { res } = await dispatchCompositeDestroy(reply, manifest);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expectNoQualificationStages(res.result);
  });

  test("G7: a wet manifest-preserved refusal maps to destroy_refused without compositeGet", async () => {
    const reply = {
      dryRun: false,
      ok: false,
      removed: [],
      errors: ["stop refused"],
      purgedVolumes: false,
      manifestPreserved: true,
    };
    const manifest = storedManifest([compositeWorkload("gpu1", EXP_REL)]);

    const { res, calls } = await dispatchCompositeDestroy(reply, manifest, false);

    expect(res.ok).toBe(false);
    expect(res.result).toEqual(reply);
    expect(res.error?.code).toBe("destroy_refused");
    expectOnlyDestroy(calls, false);
  });
});
