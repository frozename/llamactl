// Part of #518: Ops Chat workload.apply dry-run flags experimental and degraded rels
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
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-workload-apply-qualification-"));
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

function modelRunYaml(name: string, value: string, targetKind: "rel" | "alias" = "rel"): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelRun",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    "  node: local",
    "  target:",
    `    kind: ${targetKind}`,
    `    value: ${value}`,
    "",
  ].join("\n");
}

function modelHostYaml(name: string, ...rels: readonly string[]): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelHost",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    "  node: local",
    "  hostedModels:",
    ...rels.map((rel) => `    - rel: ${rel}`),
    "",
  ].join("\n");
}

function qualificationLine(rel: string, stage: string): string {
  return [rel, "pin", stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(root, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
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

function wouldApplyOf(result: unknown): Record<string, unknown> {
  return (result as { wouldApply: Record<string, unknown> }).wouldApply;
}

function expectPlainPreview(result: unknown, yaml: string): void {
  expect(result).toEqual({ dryRun: true, wouldApply: { bytes: yaml.length } });
  expect(Object.hasOwn(wouldApplyOf(result), "qualificationStage")).toBe(false);
}

describe("Ops Chat workload.apply dry-run qualificationStage", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);

    expect(entry).toBeDefined();
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("R1: flags a ModelRun targeting the builtin experimental rel", async () => {
    const yaml = modelRunYaml("wl-exp", EXP_REL);

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      dryRun: true,
      wouldApply: { bytes: yaml.length, qualificationStage: "experimental" },
    });
    expect(calls).toEqual([]);
  });

  test("R2: flags a ModelHost whose first hosted rel is pinned degraded", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    const yaml = modelHostYaml("host-deg", "acme/deg.gguf", "acme/plain.gguf");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(wouldApplyOf(res.result)["qualificationStage"]).toBe("degraded");
    expect(calls).toEqual([]);
  });

  test("R3: a pin row flags a catalog-neutral rel as experimental", async () => {
    writeQualificationRows([qualificationLine("acme/pinexp.gguf", "experimental")]);
    const yaml = modelRunYaml("wl-pinexp", "acme/pinexp.gguf");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(wouldApplyOf(res.result)["qualificationStage"]).toBe("experimental");
    expect(calls).toEqual([]);
  });

  test("G1: a validated pin keeps the exact base preview shape", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "validated")]);
    const yaml = modelRunYaml("wl-validated", EXP_REL);

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expectPlainPreview(res.result, yaml);
    expect(calls).toEqual([]);
  });

  test("G2: an unflagged alias target keeps the exact base preview shape", async () => {
    const yaml = modelRunYaml("wl-alias", "fast", "alias");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expectPlainPreview(res.result, yaml);
    expect(calls).toEqual([]);
  });

  test("G3: a ModelHost is judged by its first hosted rel only", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    const yaml = modelHostYaml("host-second-deg", "acme/plain.gguf", "acme/deg.gguf");

    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expectPlainPreview(res.result, yaml);
    expect(calls).toEqual([]);
  });

  test.each([
    ["not a workload manifest", "x: 1"],
    ["unparseable yaml", "a: ["],
  ] as const)("G4: %s keeps the exact base preview shape", async (_label, yaml) => {
    const { res, calls } = await dispatchApply(yaml);

    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    expectPlainPreview(res.result, yaml);
    expect(calls).toEqual([]);
  });

  test("G5: the wet path calls workloadApply once and leaves its result untouched", async () => {
    writeQualificationRows([qualificationLine("acme/pinexp.gguf", "experimental")]);
    const yaml = modelRunYaml("wl-pinexp", "acme/pinexp.gguf");
    const reply = { action: "started", name: "wl-pinexp", node: "local" };

    const { res, calls } = await dispatchApply(yaml, false, { workloadApply: reply });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(reply);
    expect(Object.hasOwn(res.result as Record<string, unknown>, "qualificationStage")).toBe(false);
    expect(calls).toEqual([{ method: "workloadApply", input: { yaml } }]);
  });
});
