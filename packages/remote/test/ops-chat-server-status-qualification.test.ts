// Part of #518: Ops Chat server.status flags experimental and degraded running rels
import { server } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { router } from "../src/router.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const TOOL = "llamactl.server.status";
const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const PLAIN_REL = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";

type StatusSpy = ReturnType<typeof spyOn<typeof server, "serverStatus">>;

const originalEnv = { ...process.env };
let root = "";
let runtimeDir = "";
let statusSpy: StatusSpy | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-server-status-qualification-"));
  runtimeDir = join(root, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  statusSpy = undefined;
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
  statusSpy?.mockRestore();
  statusSpy = undefined;
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  rmSync(root, { recursive: true, force: true });
  root = "";
  runtimeDir = "";
});

function statusFor(rel: string | null): server.ServerStatus {
  return {
    state: "up",
    endpoint: "http://127.0.0.1:8080",
    advertisedEndpoint: "http://127.0.0.1:8080",
    pid: 4242,
    health: { httpCode: 200, reachable: true },
    listenerPid: 4242,
    foreign: false,
    rel,
    extraArgs: [],
    startedAt: "2026-01-02T03:04:05.000Z",
    host: "127.0.0.1",
    port: 8080,
    binary: "/opt/llama.cpp/llama-server",
    tunedProfile: "m4pro",
  };
}

function mockServerStatus(rel: string | null): StatusSpy {
  return spyOn(server, "serverStatus").mockImplementation(() => Promise.resolve(statusFor(rel)));
}

type RunToolResult = Awaited<ReturnType<ReturnType<typeof router.createCaller>["operatorRunTool"]>>;

async function runServerStatus(toolArguments: Record<string, unknown>): Promise<RunToolResult> {
  return await router.createCaller({}).operatorRunTool({
    name: TOOL,
    arguments: toolArguments,
    dryRun: false,
  });
}

function qualificationLine(
  rel: string,
  action: "pin" | "freeze" | "applied",
  stage: string,
): string {
  return [rel, action, stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(root, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

function expectNoQualificationStage(result: Record<string, unknown>): void {
  expect(Object.hasOwn(result, "qualificationStage")).toBe(false);
}

describe("Ops Chat llamactl.server.status qualificationStage", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);

    expect(entry).toBeDefined();
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("S1: flags the builtin experimental catalog stage without an override file", async () => {
    const spy = mockServerStatus(EXP_REL);
    statusSpy = spy;

    const res = await runServerStatus({ workload: "w1" });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ ...statusFor(EXP_REL), qualificationStage: "experimental" });
    expect(spy.mock.calls[0]?.[0]).toEqual({ name: "w1" });
  });

  test("S2: flags an override-degraded running rel as degraded", async () => {
    const rel = "acme/deg.gguf";
    writeQualificationRows([qualificationLine(rel, "pin", "degraded")]);
    const spy = mockServerStatus(rel);
    statusSpy = spy;

    const res = await runServerStatus({ workload: "w1" });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ ...statusFor(rel), qualificationStage: "degraded" });
    expect(spy.mock.calls[0]?.[0]).toEqual({ name: "w1" });
  });

  test("S3 guard: a validated pin on the experimental rel keeps the exact base shape", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "pin", "validated")]);
    statusSpy = mockServerStatus(EXP_REL);

    const res = await runServerStatus({ workload: "w1" });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ ...statusFor(EXP_REL) });
    expectNoQualificationStage(res.result as Record<string, unknown>);
  });

  test("S4 guard: null and unflagged rels keep the exact base shape", async () => {
    for (const rel of [null, PLAIN_REL] as const) {
      statusSpy?.mockRestore();
      statusSpy = mockServerStatus(rel);

      const res = await runServerStatus({ workload: "w1" });

      expect(res.ok).toBe(true);
      expect(res.result).toEqual({ ...statusFor(rel) });
      expectNoQualificationStage(res.result as Record<string, unknown>);
    }
  });

  test("S5 guard: a missing workload argument fails before querying status", async () => {
    const spy = mockServerStatus(PLAIN_REL);
    statusSpy = spy;

    const res = await runServerStatus({});

    expect(res.ok).toBe(false);
    expect(res.error?.message).toContain("missing required argument: workload");
    expect(spy).not.toHaveBeenCalled();
  });
});
