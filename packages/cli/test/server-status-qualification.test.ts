// Part of #518: server status flags experimental and degraded running rels
import { qualificationOverrides, type server } from "@llamactl/core";
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runServer } from "../src/commands/server.js";
import { __resetTestSeams, __setTestSeams, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";

const origStderrWrite = process.stderr.write.bind(process.stderr);
const origStdoutWrite = process.stdout.write.bind(process.stdout);

let stderrChunks: string[] = [];
let stdoutChunks: string[] = [];
let tmpRuntimeDir = "";
let qualificationOverridesFile = "";
let savedRuntime: string | undefined;
let savedQualificationOverrides: string | undefined;
let savedCustomCatalog: string | undefined;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(() => {
  stderrChunks = [];
  stdoutChunks = [];
  tmpRuntimeDir = mkdtempSync(join(tmpdir(), "llamactl-server-status-test-"));
  qualificationOverridesFile = join(tmpRuntimeDir, "qualification-overrides.tsv");
  savedRuntime = process.env["LOCAL_AI_RUNTIME_DIR"];
  savedQualificationOverrides = process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"];
  savedCustomCatalog = process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"];
  process.env["LOCAL_AI_RUNTIME_DIR"] = tmpRuntimeDir;
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = qualificationOverridesFile;
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmpRuntimeDir, "curated-models.tsv");
  process.stderr.write = (chunk: string | Uint8Array, ..._rest: unknown[]): boolean => {
    if (typeof chunk === "string") stderrChunks.push(chunk);
    return true;
  };
  process.stdout.write = (chunk: string | Uint8Array, ..._rest: unknown[]): boolean => {
    if (typeof chunk === "string") stdoutChunks.push(chunk);
    return true;
  };
});

afterEach(() => {
  process.stderr.write = origStderrWrite;
  process.stdout.write = origStdoutWrite;
  __resetTestSeams();
  resetGlobals();
  rmSync(tmpRuntimeDir, { recursive: true, force: true });
  restoreEnv("LOCAL_AI_RUNTIME_DIR", savedRuntime);
  restoreEnv("LOCAL_AI_QUALIFICATION_OVERRIDES_FILE", savedQualificationOverrides);
  restoreEnv("LOCAL_AI_CUSTOM_CATALOG_FILE", savedCustomCatalog);
});

function statusFor(rel: string | null, state: "up" | "down" = "up"): server.ServerStatus {
  return {
    state,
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

function makeRemoteSeams(status: server.ServerStatus): { inputs: unknown[] } {
  const cfg = configSchema.freshConfig();
  cfg.clusters[0]!.nodes.push({ name: "gpu1", endpoint: "https://gpu1.lan:7843" });
  const inputs: unknown[] = [];
  const mockClient = {
    serverStatus: {
      query: (input: unknown): Promise<server.ServerStatus> => {
        inputs.push(input);
        return Promise.resolve(status);
      },
    },
  } as unknown as NodeClient;
  __setTestSeams({ config: cfg, nodeClient: mockClient });
  setGlobals({ nodeName: "gpu1", contextName: null, configPath: null });
  return { inputs };
}

function pinStage(rel: string, stage: "degraded" | "validated"): void {
  qualificationOverrides.writeQualificationOverride(qualificationOverridesFile, {
    rel,
    action: "pin",
    stage,
    author: "t",
    reason: "t",
  });
}

async function invoke(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  stdoutChunks = [];
  stderrChunks = [];
  const code = await runServer(args);
  return { code, stdout: stdoutChunks.join(""), stderr: stderrChunks.join("") };
}

function expectTextFlag(stdout: string, rel: string, stage: string): void {
  const lines = stdout.split("\n");
  const relIndex = lines.indexOf(`rel=${rel}`);
  expect(relIndex).toBeGreaterThanOrEqual(0);
  expect(lines[relIndex + 1]).toBe(`qualification=${stage}`);
}

function unflaggedText(status: server.ServerStatus): string {
  const lines = [
    `state=${status.state}`,
    `endpoint=${status.endpoint}`,
    `pid=${String(status.pid ?? "none")}`,
    `http=${String(status.health.httpCode ?? "unreachable")}`,
  ];
  if (status.rel !== null) lines.push(`rel=${status.rel}`);
  lines.push("");
  return lines.join("\n");
}

function expectOriginalStatusKeys(
  parsed: Record<string, unknown>,
  status: server.ServerStatus,
): void {
  for (const [key, value] of Object.entries(status)) {
    expect(parsed[key], key).toEqual(value);
  }
}

describe("#518 server status qualification stage", () => {
  test("R1 flags a catalog-experimental rel in text output", async () => {
    const status = statusFor(GLM);
    makeRemoteSeams(status);

    const result = await invoke(["status", "--name", "w1"]);

    expect(result.code).toBe(0);
    expectTextFlag(result.stdout, GLM, "experimental");
  });

  test("R2 flags an override-degraded rel in text output", async () => {
    pinStage(PLAIN, "degraded");
    for (const state of ["up", "down"] as const) {
      const status = statusFor(PLAIN, state);
      makeRemoteSeams(status);

      const result = await invoke(["status", "--name", "w1"]);

      expect(result.code).toBe(state === "up" ? 0 : 1);
      expectTextFlag(result.stdout, PLAIN, "degraded");
    }
  });

  test("R3 adds qualificationStage to json for a catalog-experimental rel", async () => {
    const status = statusFor(GLM);
    makeRemoteSeams(status);

    const result = await invoke(["status", "--name", "w1", "--json"]);

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed["qualificationStage"]).toBe("experimental");
    expectOriginalStatusKeys(parsed, status);
  });

  test("R4 adds qualificationStage to json for an override-degraded rel", async () => {
    pinStage(PLAIN, "degraded");
    const status = statusFor(PLAIN);
    makeRemoteSeams(status);

    const result = await invoke(["status", "--name", "w1", "--json"]);

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed["qualificationStage"]).toBe("degraded");
    expectOriginalStatusKeys(parsed, status);
  });

  test("G1 unflagged and validated rels keep byte-identical output", async () => {
    for (const stage of [undefined, "validated"] as const) {
      if (stage !== undefined) pinStage(PLAIN, stage);
      const status = statusFor(PLAIN);
      makeRemoteSeams(status);

      const text = await invoke(["status", "--name", "w1"]);
      expect(text.code).toBe(0);
      expect(text.stdout).toBe(unflaggedText(status));
      expect(text.stdout.split("\n").some((line) => line.startsWith("qualification="))).toBe(false);

      const json = await invoke(["status", "--name", "w1", "--json"]);
      expect(json.code).toBe(0);
      expect(json.stdout).toBe(`${JSON.stringify(status, null, 2)}\n`);
      const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
      expect(Object.hasOwn(parsed, "qualificationStage")).toBe(false);
    }
  });

  test("G2 a null rel prints no rel or qualification flag", async () => {
    const status = statusFor(null);
    makeRemoteSeams(status);

    const text = await invoke(["status", "--name", "w1"]);
    expect(text.code).toBe(0);
    expect(text.stdout.split("\n").some((line) => line.startsWith("rel="))).toBe(false);
    expect(text.stdout.split("\n").some((line) => line.startsWith("qualification="))).toBe(false);

    const json = await invoke(["status", "--name", "w1", "--json"]);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(Object.hasOwn(parsed, "qualificationStage")).toBe(false);
  });

  test("G3 state down keeps exit code 1 for a degraded rel", async () => {
    pinStage(PLAIN, "degraded");
    makeRemoteSeams(statusFor(PLAIN, "down"));

    const result = await invoke(["status", "--name", "w1"]);

    expect(result.code).toBe(1);
  });

  test("G4 sends exactly the workload status query", async () => {
    const { inputs } = makeRemoteSeams(statusFor(PLAIN));

    const result = await invoke(["status", "--name", "w1"]);

    expect(result.code).toBe(0);
    expect(inputs).toEqual([{ workload: "w1" }]);
  });
});
