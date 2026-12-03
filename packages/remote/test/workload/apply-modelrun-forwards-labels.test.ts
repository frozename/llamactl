/**
 * #517 — RED tests for control-plane ModelRun applies forwarding
 * `metadata.labels` into the agent's `serverStart` input. The fake client
 * captures the wire input and completes the start in-process, so no engine
 * ever spawns; at base `startCoordinator` omits `labels`, so AL1 fails BY
 * ASSERTION while the empty-labels guard remains green.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelRun } from "../../src/workload/schema.js";

import { mkdirSync, mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { applyManifest, type WorkloadClient } from "../../src/workload/apply.js";

const GROUP_LABEL = "llamactl.io/residency-group";
const TARGET = "other/missing.gguf";
const ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "DEV_STORAGE",
  "LLAMA_CPP_MODELS",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMACTL_CONFIG",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];
type ServerStartInput = Parameters<WorkloadClient["serverStart"]["subscribe"]>[0] & {
  labels?: Record<string, string>;
};

let root = "";
let workloadsDir = "";
let savedEnv: [EnvKey, string | undefined][] = [];

function makeCapturingClient(startInputs: ServerStartInput[]): WorkloadClient {
  return {
    serverStatus: {
      async query(): ReturnType<WorkloadClient["serverStatus"]["query"]> {
        await Promise.resolve();
        return {
          state: "down",
          rel: null,
          extraArgs: [],
          pid: null,
          host: null,
          port: null,
          binary: null,
          endpoint: "",
        };
      },
    },
    serverStop: {
      async mutate(): Promise<unknown> {
        await Promise.resolve();
        return {};
      },
    },
    serverStart: {
      subscribe(input, callbacks): { unsubscribe(): undefined } {
        startInputs.push(input);
        queueMicrotask(() => {
          callbacks.onData({
            type: "done",
            result: { ok: true, pid: 42, endpoint: "http://127.0.0.1:8080" },
          });
          callbacks.onComplete();
        });
        return {
          unsubscribe(): undefined {
            return undefined;
          },
        };
      },
    },
    modelHostStart: {
      subscribe(_input, callbacks): { unsubscribe(): undefined } {
        queueMicrotask(() => {
          callbacks.onData({ type: "done", result: { ok: true } });
          callbacks.onComplete();
        });
        return {
          unsubscribe(): undefined {
            return undefined;
          },
        };
      },
    },
    modelHostStop: {
      async mutate(): Promise<unknown> {
        await Promise.resolve();
        return {};
      },
    },
    modelHostStatus: {
      async query(): Promise<{ state: string; pid: null }> {
        await Promise.resolve();
        return { state: "Stopped", pid: null };
      },
    },
    rpcServerStart: {
      subscribe(_input, callbacks): { unsubscribe(): undefined } {
        queueMicrotask(() => {
          callbacks.onData({
            type: "done",
            result: { ok: true, pid: 99, endpoint: "127.0.0.1:50052" },
          });
          callbacks.onComplete();
        });
        return {
          unsubscribe(): undefined {
            return undefined;
          },
        };
      },
    },
    rpcServerStop: {
      async mutate(): Promise<unknown> {
        await Promise.resolve();
        return {};
      },
    },
    rpcServerDoctor: {
      async query(): Promise<{ ok: true; path: string; llamaCppBin: string }> {
        await Promise.resolve();
        return { ok: true, path: "/fake/rpc-server", llamaCppBin: "/fake/bin" };
      },
    },
  };
}

function makeModelRun(labels: Record<string, string>, name = "test-model"): ModelRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: { name, labels, annotations: {} },
    spec: {
      node: "local",
      enabled: true,
      gateway: false,
      allowExternalBind: false,
      target: { kind: "rel", value: TARGET },
      extraArgs: [],
      workers: [],
      restartPolicy: "Always",
      timeoutSeconds: 30,
    },
  };
}

beforeEach(() => {
  savedEnv = ENV_KEYS.map((key) => [key, process.env[key]]);
  root = mkdtempSync(join(tmpdir(), "llamactl-apply-modelrun-labels-"));
  workloadsDir = join(root, "workloads");
  mkdirSync(workloadsDir, { recursive: true });
  mkdirSync(join(root, "models"), { recursive: true });
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMA_CPP_MODELS: join(root, "models"),
    LOCAL_AI_RUNTIME_DIR: join(root, "runtime"),
    LLAMACTL_CONFIG: join(root, "config-missing"),
    LLAMACTL_RESIDENCY_STORE: join(root, "residency", "operations.sqlite"),
    LLAMACTL_NODE_NAME: "local",
  });
  Reflect.deleteProperty(process.env, "DEV_STORAGE");
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  savedEnv = [];
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("applyManifest ModelRun label forwarding", () => {
  test("AL1: metadata.labels are forwarded on the serverStart input", async () => {
    const labels = { [GROUP_LABEL]: "z13-large-gpu", team: "fleet" };
    const startInputs: ServerStartInput[] = [];

    const outcome = await applyManifest({
      manifest: makeModelRun(labels),
      getClient: () => makeCapturingClient(startInputs),
      workloadsDir,
    });

    expect(outcome.ok).toBe(true);
    expect(startInputs).toHaveLength(1);
    expect(startInputs[0]?.labels).toEqual(labels);
  });

  test("AL2: empty metadata.labels are not forwarded as a labels key", async () => {
    const startInputs: ServerStartInput[] = [];

    const outcome = await applyManifest({
      manifest: makeModelRun({}),
      getClient: () => makeCapturingClient(startInputs),
      workloadsDir,
    });

    expect(outcome.ok).toBe(true);
    expect(startInputs).toHaveLength(1);
    const input = startInputs[0];
    expect(input).toBeDefined();
    if (input === undefined) return;
    expect("labels" in input).toBe(false);
  });
});
