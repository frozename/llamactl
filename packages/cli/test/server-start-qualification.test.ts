// Part of #518: server start flags experimental and degraded started rels
import { qualificationOverrides } from "@llamactl/core";
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runServer } from "../src/commands/server.js";
import { __resetTestSeams, __setTestSeams, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { mkdirSync, mkdtempSync, rmSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";

const ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_BIN",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
] as const;

type SubscribeHandlers = {
  onData: (e: unknown) => void;
  onError: (e: unknown) => void;
  onComplete: () => void;
  onStarted?: () => void;
};

function startClient(inputs: unknown[], result: Record<string, unknown>): NodeClient {
  return new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop !== "serverStart") return undefined;
        return {
          subscribe: (input: unknown, handlers: SubscribeHandlers): { unsubscribe: () => void } => {
            inputs.push(input);
            queueMicrotask(() => {
              handlers.onData({ type: "done", result });
              handlers.onComplete();
            });
            return {
              unsubscribe(): void {
                return;
              },
            };
          },
        };
      },
    },
  ) as NodeClient;
}

const START_RESULT = {
  ok: true,
  pid: 4242,
  endpoint: "http://127.0.0.1:18080",
  advertisedEndpoint: "http://127.0.0.1:18080",
  tunedProfile: null,
  retried: false,
};

const FAILED_RESULT = { ...START_RESULT, ok: false, pid: null, error: "boom" };

let tmp = "";
let qualificationOverridesFile = "";
let savedEnv: Record<string, string | undefined> = {};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-server-start-"));
  for (const dir of ["workloads", "models", "runtime", "bin", "dev"]) {
    mkdirSync(join(tmp, dir), { recursive: true });
  }
  qualificationOverridesFile = join(tmp, "qualification-overrides.tsv");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: join(tmp, "workloads"),
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LOCAL_AI_RUNTIME_DIR: join(tmp, "runtime"),
    LLAMA_CPP_MODELS: join(tmp, "models"),
    LLAMA_CPP_BIN: join(tmp, "bin"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: qualificationOverridesFile,
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "curated-models.tsv"),
  });
});

afterEach(() => {
  for (const key of ENV_KEYS) restoreEnv(key, savedEnv[key]);
  __resetTestSeams();
  resetGlobals();
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  qualificationOverridesFile = "";
});

function setup(inputs: unknown[], result: Record<string, unknown>): void {
  const cfg = configSchema.freshConfig();
  cfg.clusters[0]!.nodes.push({ name: "gpu1", endpoint: "https://gpu1.lan:7843" });
  __setTestSeams({ config: cfg, nodeClient: startClient(inputs, result) });
  setGlobals({ nodeName: "gpu1", contextName: null, configPath: null });
}

type Stage = "experimental" | "candidate" | "validated" | "production" | "degraded";

function writeStage(rel: string, action: "pin" | "applied", stage: Stage): void {
  qualificationOverrides.writeQualificationOverride(qualificationOverridesFile, {
    rel,
    action,
    stage,
    author: "t",
    reason: "t",
  });
}

async function invoke(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const { result, stdout, stderr } = await captureProcessStreams(() => runServer(args));
  return { code: result, stdout, stderr };
}

function parseJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("#518 server start qualification stage", () => {
  test("R1 flags a catalog-experimental rel in text output", async () => {
    const inputs: unknown[] = [];
    setup(inputs, START_RESULT);

    const result = await invoke(["start", "--name", "wl", GLM]);

    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines[0]).toBe("llama-server up pid=4242 endpoint=http://127.0.0.1:18080");
    expect(lines[1]).toBe("qualification=experimental");
  });

  test("R2 flags a pin-degraded rel in text output", async () => {
    writeStage(PLAIN, "pin", "degraded");
    const inputs: unknown[] = [];
    setup(inputs, START_RESULT);

    const result = await invoke(["start", "--name", "wl", PLAIN]);

    expect(result.code).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines[0]).toBe("llama-server up pid=4242 endpoint=http://127.0.0.1:18080");
    expect(lines[1]).toBe("qualification=degraded");
  });

  test("R3 adds qualificationStage to json for a catalog-experimental rel", async () => {
    const inputs: unknown[] = [];
    setup(inputs, START_RESULT);

    const result = await invoke(["start", "--name", "wl", "--json", GLM]);

    expect(result.code).toBe(0);
    expect(parseJson(result.stdout)).toEqual({
      ...START_RESULT,
      qualificationStage: "experimental",
    });
  });

  test("R4 adds qualificationStage to json for an applied-degraded rel", async () => {
    writeStage(PLAIN, "applied", "degraded");
    const inputs: unknown[] = [];
    setup(inputs, START_RESULT);

    const result = await invoke(["start", "--name", "wl", "--json", PLAIN]);

    expect(result.code).toBe(0);
    expect(parseJson(result.stdout)).toEqual({
      ...START_RESULT,
      qualificationStage: "degraded",
    });
  });

  test("R5 documents the start qualification signal in help", async () => {
    const inputs: unknown[] = [];
    setup(inputs, START_RESULT);

    const result = await invoke(["start", "--help"]);

    expect(result.code).toBe(0);
    const section = result.stdout.slice(
      result.stdout.indexOf("  start <target>"),
      result.stdout.indexOf("  stop ["),
    );
    expect(section).toContain("qualification=<stage>");
    expect(section).toContain("qualificationStage");
  });

  test("G1 unstaged and promotable pinned rels keep byte-identical output", async () => {
    for (const stage of [undefined, "validated", "candidate", "production"] as const) {
      if (stage !== undefined) writeStage(PLAIN, "pin", stage);

      const textInputs: unknown[] = [];
      setup(textInputs, START_RESULT);
      const text = await invoke(["start", "--name", "wl", PLAIN]);
      expect(text.code).toBe(0);
      expect(text.stdout).toBe("llama-server up pid=4242 endpoint=http://127.0.0.1:18080\n");

      const jsonInputs: unknown[] = [];
      setup(jsonInputs, START_RESULT);
      const json = await invoke(["start", "--name", "wl", "--json", PLAIN]);
      expect(json.code).toBe(0);
      const parsed = parseJson(json.stdout);
      expect(parsed).toEqual(START_RESULT);
      expect(Object.hasOwn(parsed, "qualificationStage")).toBe(false);
    }
  });

  test("G2 an alias target never inherits an exact-string qualification pin", async () => {
    writeStage("fast", "pin", "degraded");

    const textInputs: unknown[] = [];
    setup(textInputs, START_RESULT);
    const text = await invoke(["start", "--name", "wl", "fast"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toBe("llama-server up pid=4242 endpoint=http://127.0.0.1:18080\n");

    const jsonInputs: unknown[] = [];
    setup(jsonInputs, START_RESULT);
    const json = await invoke(["start", "--name", "wl", "--json", "fast"]);
    expect(json.code).toBe(0);
    const parsed = parseJson(json.stdout);
    expect(parsed).toEqual(START_RESULT);
    expect(Object.hasOwn(parsed, "qualificationStage")).toBe(false);
  });

  test("G3 a failed start stays unflagged in text and json", async () => {
    const textInputs: unknown[] = [];
    setup(textInputs, FAILED_RESULT);
    const text = await invoke(["start", "--name", "wl", GLM]);
    expect(text.code).toBe(1);
    expect(text.stdout).toBe("");
    expect(text.stderr).toContain("boom");

    const jsonInputs: unknown[] = [];
    setup(jsonInputs, FAILED_RESULT);
    const json = await invoke(["start", "--name", "wl", "--json", GLM]);
    expect(json.code).toBe(1);
    expect(parseJson(json.stdout)).toEqual(FAILED_RESULT);
  });

  test("G4 sends exactly the workload start input without a qualification key", async () => {
    const inputs: unknown[] = [];
    setup(inputs, START_RESULT);

    const result = await invoke(["start", "--name", "wl", GLM]);

    expect(result.code).toBe(0);
    expect(inputs).toEqual([{ workload: "wl", target: GLM }]);
  });
});
