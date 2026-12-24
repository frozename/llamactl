import type { spawn as nodeSpawn } from "node:child_process";

import { openAggregatorDb, writeSnapshot } from "@llamactl/fleet-supervisor";
import { recordMeasuredMemoryCalibration } from "@llamactl/fleet-supervisor/measured-memory";
import { describe, expect, mock, spyOn, test } from "bun:test";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import type { ModelHostManifest } from "../../src/workload/modelhost-schema.js";
import type { ModelRun } from "../../src/workload/schema.js";

import { setWorkloadEnabledWithDeps } from "../../../cli/src/commands/setEnabled.js";
import * as modelHostState from "../../../core/src/engines/state.js";
import { readModelHostState, removeModelHostState } from "../../../core/src/engines/state.js";
import { resolveEnv } from "../../../core/src/env.js";
import {
  calibrateMeasuredEnvelope,
  type CalibrationSample,
  type MeasuredEnvelope,
  memoryCalibrationKey,
  type MemoryCalibrationKey,
} from "../../../core/src/resources/memory.js";
import * as fs from "../../src/safe-fs.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { applyManifest, applyOneModelHost, type WorkloadClient } from "../../src/workload/apply.js";
import { listModelHosts, saveModelHost } from "../../src/workload/modelhost-store.js";
import { reconcileOnce } from "../../src/workload/reconciler.js";

type JournalEntry = {
  kind: string;
  subject?: string;
  to?: string;
  signal?: string;
  decision?: {
    chosenNode?: string;
    scores?: unknown[];
  };
};

function parseJournalEntry(line: string): JournalEntry {
  return JSON.parse(line) as JournalEntry;
}

const spawnStub = ((..._args: Parameters<typeof nodeSpawn>) =>
  ({ pid: 99999 }) as ReturnType<typeof nodeSpawn>) as unknown as typeof nodeSpawn;

function spawnResult(): ReturnType<typeof nodeSpawn> {
  return { pid: 99999 } as ReturnType<typeof nodeSpawn>;
}

function makeModelRunClient(): WorkloadClient {
  return {
    serverStatus: {
      query: () =>
        Promise.resolve({
          state: "down",
          rel: null,
          extraArgs: [],
          pid: null,
          host: null,
          port: null,
          binary: null,
          endpoint: "",
        }),
    },
    serverStop: { mutate: () => Promise.resolve({ ok: true }) },
    serverStart: {
      subscribe: (_input, callbacks): { unsubscribe: () => undefined } => {
        queueMicrotask(() => {
          callbacks.onData({
            type: "done",
            result: { ok: true, pid: 111, endpoint: "http://127.0.0.1:18080" },
          });
          callbacks.onComplete();
        });
        return { unsubscribe: () => undefined };
      },
    },
    modelHostStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
    modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
    modelHostStatus: { query: () => Promise.resolve({ state: "Running" }) },
    rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
    rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
    rpcServerDoctor: { query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }) },
  };
}

function makePlacementClient(): WorkloadClient {
  return {
    serverStatus: {
      query: () =>
        Promise.resolve({
          state: "down",
          rel: null,
          extraArgs: [],
          pid: null,
          host: null,
          port: null,
          binary: null,
          endpoint: "",
        }),
    },
    serverStop: { mutate: () => Promise.resolve({ ok: true }) },
    serverStart: {
      subscribe: (_input, callbacks): { unsubscribe: () => undefined } => {
        queueMicrotask(() => {
          callbacks.onData({
            type: "done",
            result: { ok: true, pid: 123, endpoint: "http://127.0.0.1:18180" },
          });
          callbacks.onComplete();
        });
        return { unsubscribe: () => undefined };
      },
    },
    modelHostStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
    modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
    modelHostStatus: { query: () => Promise.resolve({ state: "Stopped", pid: null }) },
    rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
    rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
    rpcServerDoctor: { query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }) },
  };
}

function modelRunManifestForPlacement(overrides: Partial<ModelRun["spec"]> = {}): ModelRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: { name: "qwen-run", labels: {}, annotations: {} },
    spec: {
      node: "auto",
      placement: "auto",
      enabled: true,
      target: { kind: "rel", value: "qwen3.6-35b-MTP-Q4_0-Q6_K.gguf" },
      extraArgs: [],
      workers: [],
      restartPolicy: "Always",
      allowExternalBind: false,
      timeoutSeconds: 60,
      gateway: false,
      ...overrides,
    },
  };
}

function writeClusterSnapshot(
  dbPath: string,
  node: string,
  ts: string,
  freeMb: number,
  workloads: { name: string; models?: string[] }[] = [],
): void {
  const db = openAggregatorDb(dbPath);
  try {
    writeSnapshot(db, node, {
      kind: "fleet-snapshot",
      ts,
      node,
      node_mem: {
        free_mb: freeMb,
        active_mb: 0,
        inactive_mb: 0,
        wired_mb: 0,
        compressor_mb: 0,
        swap_in: 0,
        swap_out: 0,
      },
      workloads: workloads.map((w) => ({
        name: w.name,
        kind: "ModelRun",
        endpoint: "http://127.0.0.1:8080",
        priority: 50,
        rss_mb: null,
        request_rate_5m: 0,
        error_rate_5m: 0,
        p50_ms: 10,
        p95_ms: 20,
        models: w.models ?? [],
        reachable: true,
        consecutiveErrors: 0,
      })),
    });
  } finally {
    db.close();
  }
}

describe("applyManifest — kind dispatch", () => {
  function makeModelHostManifest(name: string, expectedMemoryGiB: number): ModelHostManifest {
    return {
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name },
      spec: {
        engine: "omlx",
        node: "local",
        enabled: true,
        binary: "/usr/bin/true",
        endpoint: { host: "127.0.0.1", port: 18094 },
        resources: { expectedMemoryGiB },
        hostedModels: [{ rel: `mlx-community/${name}` }],
        extraArgs: [],
        restartPolicy: "Always",
        timeoutSeconds: 60,
      },
    };
  }

  test("applyOneModelHost on a remote node does not persist local sidecar state and uses node dispatch client methods", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-"));
    const captured: { spawnCalls: number; startInput?: unknown; statusCalls: number } = {
      spawnCalls: 0,
      statusCalls: 0,
    };
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (input, callbacks) => {
          captured.startInput = input;
          queueMicrotask(() => {
            callbacks.onData({ type: "done", result: { ok: true } });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: {
        query: () => {
          captured.statusCalls += 1;
          return Promise.resolve({ state: "Running", pid: 3333 });
        },
      },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };
    const fakeSpawn = mock((): ReturnType<typeof nodeSpawn> => {
      captured.spawnCalls += 1;
      return spawnResult();
    }) as unknown as typeof nodeSpawn;

    const manifest: ModelHostManifest = {
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name: "mlx-host-test" },
      spec: {
        engine: "omlx",
        node: "mac-mini",
        enabled: true,
        binary: "/usr/bin/true",
        endpoint: { host: "127.0.0.1", port: 18094 },
        hostedModels: [{ rel: "mlx-community/Test-MLX-4bit" }],
        extraArgs: ["--max-concurrent-requests", "1"],
        restartPolicy: "Always",
        timeoutSeconds: 60,
      },
    };

    try {
      const result = await applyManifest({
        manifest,
        workloadsDir: join(tmp, "workloads"),
        getClient: () => client,
        spawn: fakeSpawn,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      expect(fakeSpawn).not.toHaveBeenCalled();
      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe("ModelHost");
      if (result.kind !== "ModelHost") return;
      expect(result.pid).toBe(3333);
      // Remote-node dispatch owns sidecar state; local controller must not write one.
      expect(
        readModelHostState(
          { name: "mlx-host-test" },
          resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: tmp }),
        ),
      ).toBeNull();
      expect(captured.spawnCalls).toBe(0);
      expect(captured.statusCalls).toBe(1);
      expect(captured.startInput).toEqual({
        workload: "mlx-host-test",
        timeoutSeconds: 60,
        manifest,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  function makeExternalBindManifest(spec: Partial<ModelHostManifest["spec"]>): ModelHostManifest {
    return {
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name: "mlx-host-bind" },
      spec: {
        engine: "omlx",
        node: "mac-mini",
        enabled: true,
        binary: "/usr/bin/true",
        endpoint: { host: "0.0.0.0", port: 18094 },
        hostedModels: [{ rel: "mlx-community/Bind-Test-4bit" }],
        extraArgs: [],
        restartPolicy: "Always",
        timeoutSeconds: 60,
        ...spec,
      },
    };
  }

  test("applyOneModelHost refuses a non-loopback endpoint without allowExternalBind", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-bind-refuse-"));
    let startSubscribes = 0;
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (_input, callbacks) => {
          startSubscribes += 1;
          queueMicrotask(() => {
            callbacks.onData({ type: "done", result: { ok: true, pid: 123, state: "Running" } });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 123 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    try {
      const result = await applyManifest({
        manifest: makeExternalBindManifest({}),
        workloadsDir: join(tmp, "workloads"),
        getNodeBudgetGiB: () => 64,
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain("allowExternalBind");
      expect(startSubscribes).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost dispatches modelHostStart when allowExternalBind is set", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-bind-allow-"));
    let startSubscribes = 0;
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (_input, callbacks) => {
          startSubscribes += 1;
          queueMicrotask(() => {
            callbacks.onData({ type: "done", result: { ok: true, pid: 123, state: "Running" } });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 123 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    try {
      const result = await applyManifest({
        manifest: makeExternalBindManifest({ allowExternalBind: true }),
        workloadsDir: join(tmp, "workloads"),
        getNodeBudgetGiB: () => 64,
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(startSubscribes).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost can still disable a ModelHost bound externally", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-bind-disable-"));
    let stopCalls = 0;
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStop: {
        mutate: () => {
          stopCalls += 1;
          return Promise.resolve({ ok: true });
        },
      },
      modelHostStatus: { query: () => Promise.resolve({ state: "Stopped", pid: null }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    try {
      const result = await applyManifest({
        manifest: makeExternalBindManifest({ enabled: false }),
        workloadsDir: join(tmp, "workloads"),
        getNodeBudgetGiB: () => 64,
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(stopCalls).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost uses a single directory scan for admission", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-admission-scan-"));
    const workloadsDir = join(tmp, "workloads");
    saveModelHost(makeModelHostManifest("mlx-host-a", 4), workloadsDir);
    saveModelHost(makeModelHostManifest("mlx-host-b", 4), workloadsDir);
    const readdirSpy = spyOn(fs, "readdirSync");
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (_input, callbacks) => {
          queueMicrotask(() => {
            callbacks.onData({ type: "done", result: { ok: true, pid: 123, state: "Running" } });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 123 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    try {
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-c", 4),
        workloadsDir,
        getNodeBudgetGiB: () => 16,
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(readdirSpy).toHaveBeenCalledTimes(1);
    } finally {
      readdirSpy.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost rejects when incumbent ModelHosts already exhaust the node budget", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-budget-"));
    const workloadsDir = join(tmp, "workloads");
    saveModelHost(makeModelHostManifest("mlx-host-a", 6), workloadsDir);
    saveModelHost(makeModelHostManifest("mlx-host-b", 6), workloadsDir);
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (_input, callbacks) => {
          queueMicrotask(() => {
            callbacks.onData({ type: "done", result: { ok: true, pid: 123, state: "Running" } });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 123 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    const result = await applyManifest({
      manifest: makeModelHostManifest("mlx-host-c", 6),
      workloadsDir,
      getNodeBudgetGiB: () => 16,
      getClient: () => client,
      spawn: spawnStub,
      env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("would reserve 18.0 GiB");

    rmSync(tmp, { recursive: true, force: true });
  });

  const hostGiB = totalmem() / 1024 ** 3;

  function modelHostOnNode(
    name: string,
    expectedMemoryGiB: number,
    node: string,
  ): ModelHostManifest {
    const manifest = makeModelHostManifest(name, expectedMemoryGiB);
    return { ...manifest, spec: { ...manifest.spec, node } };
  }

  function makeNodeFactsClient(memBytes: number | "reject"): {
    client: WorkloadClient;
    nodeFactsCalls: { count: number };
    startCalls: { count: number };
  } {
    const nodeFactsCalls = { count: 0 };
    const startCalls = { count: 0 };
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: {
        subscribe: (_input, callbacks): { unsubscribe: () => undefined } => {
          startCalls.count += 1;
          queueMicrotask(() => {
            callbacks.onData({
              type: "done",
              result: { ok: true, pid: 456, endpoint: "http://127.0.0.1:8181" },
            });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStart: {
        subscribe: (_input, callbacks) => {
          startCalls.count += 1;
          queueMicrotask(() => {
            callbacks.onData({ type: "done", result: { ok: true, pid: 123, state: "Running" } });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 123 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
      nodeFacts: {
        query: () => {
          nodeFactsCalls.count += 1;
          if (memBytes === "reject") return Promise.reject(new Error("node unreachable"));
          return Promise.resolve({ memBytes });
        },
      },
    };
    return { client, nodeFactsCalls, startCalls };
  }

  test("remote ModelHost admission budget comes from the node's reported memory", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-nodemem-"));
    const { client, nodeFactsCalls } = makeNodeFactsClient(4 * hostGiB * 1024 ** 3);
    try {
      const result = await applyManifest({
        manifest: modelHostOnNode("mlx-host-nodemem", 2 * hostGiB, "mac-mini"),
        workloadsDir: join(tmp, "workloads"),
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });
      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(nodeFactsCalls.count).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("remote ModelHost is refused against the node's own budget, not the controller's", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-nodemem-refuse-"));
    const { client } = makeNodeFactsClient((hostGiB / 4) * 1024 ** 3);
    try {
      const result = await applyManifest({
        manifest: modelHostOnNode("mlx-host-nodemem-refuse", hostGiB / 2, "mac-mini"),
        workloadsDir: join(tmp, "workloads"),
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain(`Budget is ${(hostGiB * 0.1875).toFixed(1)} GiB`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("remote ModelHost budget honors the NodeRun residency safety margin", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-residency-margin-"));
    const { client } = makeNodeFactsClient(4 * hostGiB * 1024 ** 3);
    try {
      // Kills: resolveModelHostBudgetGiB ignoring opts.getNodeResidency —
      // the 0.5 margin drops the budget from 3x to 2x reported memory,
      // so the 3.5x host is refused against a smaller budget.
      const result = await applyManifest({
        manifest: modelHostOnNode("mlx-host-margin", 3.5 * hostGiB, "mac-mini"),
        workloadsDir: join(tmp, "workloads"),
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
        getNodeResidency: () => ({ safetyMarginRatio: 0.5 }),
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain(`Budget is ${(hostGiB * 2).toFixed(1)} GiB`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("ModelRun admission budget honors the NodeRun residency safety margin", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelrun-residency-margin-"));
    const { client } = makeNodeFactsClient(4 * hostGiB * 1024 ** 3);
    try {
      // Kills: resolveAdmissionBudgetGiB ignoring the residency — the
      // 0.5 margin drops the budget from 3x to 2x reported memory.
      const manifest = modelRunManifestForPlacement({
        node: "mac-mini",
        resources: { expectedMemoryGiB: 3.5 * hostGiB },
      });
      const result = await applyManifest({
        manifest,
        workloadsDir: join(tmp, "workloads"),
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
        getNodeResidency: () => ({ safetyMarginRatio: 0.5 }),
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain(`Budget is ${(hostGiB * 2).toFixed(1)} GiB`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("explicit node budget and local nodes never query nodeFacts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-nodemem-skip-"));
    const { client, nodeFactsCalls } = makeNodeFactsClient(1 * 1024 ** 3);
    try {
      const explicit = await applyManifest({
        manifest: modelHostOnNode("mlx-host-nodemem-explicit", 8, "mac-mini"),
        workloadsDir: join(tmp, "workloads"),
        getNodeBudgetGiB: () => 1024,
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });
      if (!explicit.ok) console.error("ERROR:", explicit);
      expect(explicit.ok).toBe(true);

      // #274: pinned so admission does not depend on host RAM (failed under LLAMACTL_TEST_TOTALMEM_GIB=<4|1>)
      const local = await applyManifest({
        manifest: modelHostOnNode(
          "mlx-host-nodemem-local",
          Number((hostGiB * 0.5).toFixed(3)),
          "local",
        ),
        workloadsDir: join(tmp, "workloads"),
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });
      if (!local.ok) console.error("ERROR:", local);
      expect(local.ok).toBe(true);
      expect(nodeFactsCalls.count).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  for (const [label, memBytes, slug] of [
    ["nodeFacts rejects", "reject", "reject"],
    ["nodeFacts reports zero memory", 0, "zero"],
  ] as const) {
    test(`remote ModelHost refuses BudgetUnknown with zero starts when ${label}`, async () => {
      const tmp = mkdtempSync(join(tmpdir(), `llamactl-modelhost-budget-unknown-${slug}-`));
      const { client, nodeFactsCalls, startCalls } = makeNodeFactsClient(memBytes);
      try {
        const result = await applyManifest({
          manifest: modelHostOnNode(`mlx-host-nodemem-unknown-${slug}`, 1, "mac-mini"),
          workloadsDir: join(tmp, "workloads"),
          getClient: () => client,
          spawn: spawnStub,
          env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
        });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toContain("node 'mac-mini' memory budget is unknown");
        expect(result.error).not.toContain("force-admit");
        expect(nodeFactsCalls.count).toBe(1);
        expect(startCalls.count).toBe(0);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  test("remote ModelRun apply refuses BudgetUnknown with zero starts when nodeFacts rejects", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelrun-budget-unknown-"));
    const { client, nodeFactsCalls, startCalls } = makeNodeFactsClient("reject");
    try {
      const result = await applyManifest({
        manifest: modelRunManifestForPlacement({
          node: "mac-mini",
          resources: { expectedMemoryGiB: 1 },
        }),
        workloadsDir: join(tmp, "workloads"),
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain("node 'mac-mini' memory budget is unknown");
      expect(nodeFactsCalls.count).toBe(1);
      expect(startCalls.count).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost surfaces modelHostStop failures when disabling", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-disable-fail-"));
    const workloadsDir = join(tmp, "workloads");
    saveModelHost(makeModelHostManifest("mlx-host-smoke", 4), workloadsDir);
    const removeSpy = spyOn(modelHostState, "removeModelHostState");
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStop: {
        mutate: () => Promise.reject(new Error("upstream unavailable")),
      },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 123 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    try {
      const result = await applyManifest({
        manifest: {
          ...makeModelHostManifest("mlx-host-smoke", 4),
          spec: {
            ...makeModelHostManifest("mlx-host-smoke", 4).spec,
            enabled: false,
          },
        },
        workloadsDir,
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain("modelHostStop failed");
      expect(removeSpy).not.toHaveBeenCalled();
    } finally {
      removeSpy.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost preserves tracking state when modelHostStop returns ok:false", async () => {
    // A refused stop (not a transport error — the mutation resolved) means the
    // remote could not prove the recorded pid's identity. The state sidecar
    // must survive so a later pass can still find and stop the real process.
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-disable-refused-"));
    const workloadsDir = join(tmp, "workloads");
    saveModelHost(makeModelHostManifest("mlx-host-smoke", 4), workloadsDir);
    const removeSpy = spyOn(modelHostState, "removeModelHostState");
    const resolvedRuntime = resolveEnv({ LOCAL_AI_RUNTIME_DIR: tmp });
    modelHostState.writeModelHostState(
      {
        kind: "ModelHost",
        engine: "omlx",
        pid: 1234,
        host: "127.0.0.1",
        port: 8094,
        modelAliases: ["mlx-community/Qwen3-8B-MLX-4bit"],
        startedAt: new Date().toISOString(),
      },
      { name: "mlx-host-smoke" },
      resolvedRuntime,
    );
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStop: {
        mutate: () => Promise.resolve({ ok: false, error: "pid identity unknown" }),
      },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 1234 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    try {
      const result = await applyManifest({
        manifest: {
          ...makeModelHostManifest("mlx-host-smoke", 4),
          spec: {
            ...makeModelHostManifest("mlx-host-smoke", 4).spec,
            enabled: false,
          },
        },
        workloadsDir,
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain("modelHostStop");
      expect(removeSpy).not.toHaveBeenCalled();
      expect(readModelHostState({ name: "mlx-host-smoke" }, resolvedRuntime)).not.toBeNull();
    } finally {
      removeSpy.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost writes a capitalized Stopped phase when disabling", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-disable-phase-"));
    const workloadsDir = join(tmp, "workloads");
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: { query: () => Promise.resolve({ state: "Stopped", pid: null }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    try {
      const result = await applyManifest({
        manifest: {
          ...makeModelHostManifest("mlx-host-disabled", 4),
          spec: {
            ...makeModelHostManifest("mlx-host-disabled", 4).spec,
            enabled: false,
          },
        },
        workloadsDir,
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe("ModelHost");
      if (result.kind !== "ModelHost") return;
      // Disable removes the controller-side sidecar; there is no
      // observed-phase to assert on the manifest itself.
      expect(
        readModelHostState(
          { name: "mlx-host-disabled" },
          resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: tmp }),
        ),
      ).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost uses pid from done payload and skips the follow-up status query", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-pid-"));
    const captured = { statusCalls: 0 };
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (_input, callbacks) => {
          queueMicrotask(() => {
            callbacks.onData({ type: "done", result: { ok: true, pid: 99, state: "Running" } });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: {
        query: () => {
          captured.statusCalls += 1;
          return Promise.resolve({ state: "Running", pid: 123 });
        },
      },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    try {
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-pid", 4),
        // #274: pinned so admission does not depend on host RAM (failed under LLAMACTL_TEST_TOTALMEM_GIB=<4|1>)
        getNodeBudgetGiB: () => 64,
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
        workloadsDir: tmp,
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      if (result.kind !== "ModelHost") return;
      expect(result.pid).toBe(99);
      expect(captured.statusCalls).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // #220: the declared serving probe apply must carry into the state sidecar.
  const READINESS = {
    path: "/ready",
    expectStatus: 200,
    expectJson: { status: "ready" },
  };

  // #516: a llamacpp ModelHost may name the fork argv0 basenames its pid
  // identity check accepts; apply must carry spec.binaryNames into the
  // controller-side state sidecar.
  function makeGufoApplyClient(): WorkloadClient {
    return {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (_input, callbacks): { unsubscribe: () => void } => {
          queueMicrotask(() => {
            callbacks.onData({ type: "done", result: { ok: true, pid: 99, state: "Running" } });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 99 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };
  }

  function makeGufoApplyManifest(
    binaryNames?: string[],
    readiness?: ModelHostManifest["spec"]["readiness"],
  ): ModelHostManifest {
    const base = makeModelHostManifest("gufo-apply", 4);
    return {
      ...base,
      spec: {
        ...base.spec,
        engine: "llamacpp",
        binary: "/usr/local/bin/llama-server-fork-pristine",
        hostedModels: [{ rel: "gufo/model.gguf" }],
        ...(binaryNames !== undefined ? { binaryNames } : {}),
        ...(readiness !== undefined ? { readiness } : {}),
      },
    } as unknown as ModelHostManifest;
  }

  test("applyOneModelHost persists spec.binaryNames into the state sidecar", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-binarynames-"));
    try {
      const result = await applyManifest({
        manifest: makeGufoApplyManifest(["llama-server-fork-pristine"]),
        // #274: pinned so admission does not depend on host RAM (failed under LLAMACTL_TEST_TOTALMEM_GIB=<4|1>)
        getNodeBudgetGiB: () => 64,
        workloadsDir: tmp,
        getClient: () => makeGufoApplyClient(),
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      const state = readModelHostState(
        { name: "gufo-apply" },
        resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: tmp }),
      );
      expect(state).not.toBeNull();
      expect((state as unknown as { binaryNames?: string[] } | null)?.binaryNames).toEqual([
        "llama-server-fork-pristine",
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost without binaryNames writes no binaryNames key", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-nobinarynames-"));
    try {
      const result = await applyManifest({
        manifest: makeGufoApplyManifest(),
        // #274: pinned so admission does not depend on host RAM (failed under LLAMACTL_TEST_TOTALMEM_GIB=<4|1>)
        getNodeBudgetGiB: () => 64,
        workloadsDir: tmp,
        getClient: () => makeGufoApplyClient(),
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      const statePath = modelHostState.modelhostStateFile(
        resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: tmp }),
        { name: "gufo-apply" },
      );
      const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
      expect("binaryNames" in raw).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost keeps served-model ids in the state sidecar", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-servedids-"));
    try {
      const manifest = makeGufoApplyManifest(["llama-server-fork-pristine"]);
      manifest.spec.extraArgs = ["--served-model-name", "gufo-served", "--alias=gufo-alias"];
      const result = await applyManifest({
        manifest,
        // #274: pinned so admission does not depend on host RAM (failed under LLAMACTL_TEST_TOTALMEM_GIB=<4|1>)
        getNodeBudgetGiB: () => 64,
        workloadsDir: tmp,
        getClient: () => makeGufoApplyClient(),
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(
        readModelHostState(
          { name: "gufo-apply" },
          resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: tmp }),
        )?.modelAliases,
      ).toEqual(["gufo/model.gguf", "model.gguf", "gufo-served", "gufo-alias"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost persists spec.readiness into the state sidecar (#220)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-readiness-"));
    try {
      const result = await applyManifest({
        manifest: makeGufoApplyManifest(undefined, READINESS),
        // #274: pinned so admission does not depend on host RAM (failed under LLAMACTL_TEST_TOTALMEM_GIB=<4|1>)
        getNodeBudgetGiB: () => 64,
        workloadsDir: tmp,
        getClient: () => makeGufoApplyClient(),
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(
        readModelHostState(
          { name: "gufo-apply" },
          resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: tmp }),
        )?.readiness,
      ).toEqual(READINESS);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost without readiness writes no readiness key", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-noreadiness-"));
    try {
      const result = await applyManifest({
        manifest: makeGufoApplyManifest(),
        // #274: pinned so admission does not depend on host RAM (failed under LLAMACTL_TEST_TOTALMEM_GIB=<4|1>)
        getNodeBudgetGiB: () => 64,
        workloadsDir: tmp,
        getClient: () => makeGufoApplyClient(),
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      const statePath = modelHostState.modelhostStateFile(
        resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: tmp }),
        { name: "gufo-apply" },
      );
      const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
      expect("readiness" in raw).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("ModelRun manifests still take the legacy path", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelrun-legacy-"));
    const fakeSpawn = mock(() => {
      throw new Error("spawn should not be called for ModelRun manifests");
    });
    const manifest: ModelRun = {
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name: "modelrun-test", labels: {}, annotations: {} },
      spec: {
        node: "local",
        enabled: true,
        target: { kind: "rel", value: "foo/bar.gguf" },
        extraArgs: [],
        workers: [],
        restartPolicy: "Always",
        timeoutSeconds: 60,
        gateway: false,
        allowExternalBind: false,
      },
    };

    try {
      const result = await applyManifest({
        manifest,
        getClient: () => makeModelRunClient(),
        spawn: fakeSpawn,
        workloadsDir: tmp,
      });
      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.kind).toBe("ModelRun");
        if (result.kind !== "ModelRun") return;
        expect(result.result.action).toBe("started");
      }
      expect(fakeSpawn).not.toHaveBeenCalled();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("smoke flow: apply ModelHost, list it, disable it, then reconcile after kill -9", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-smoke-"));
    const workloadsDir = join(tmp, "workloads");
    const runtimeDir = join(tmp, "runtime");
    const fakeBinary = join(tmp, "omlx");
    const previousRuntimeDir = process.env["LOCAL_AI_RUNTIME_DIR"];
    const runtimeEnv = { ...process.env, LOCAL_AI_RUNTIME_DIR: runtimeDir };
    const resolvedRuntimeEnv = resolveEnv(runtimeEnv);

    let pid = 4242;
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: readModelHostState({ name: "mlx-host-smoke" }, resolvedRuntimeEnv)
              ? "up"
              : "down",
            rel: null,
            extraArgs: [],
            pid: readModelHostState({ name: "mlx-host-smoke" }, resolvedRuntimeEnv)?.pid ?? null,
            host: "127.0.0.1",
            port: 8094,
            binary: "/tmp/omlx",
            endpoint: "http://127.0.0.1:8094",
          }),
      },
      serverStop: {
        mutate: () => {
          removeModelHostState({ name: "mlx-host-smoke" }, resolvedRuntimeEnv);
          return Promise.resolve({ ok: true });
        },
      },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (_input, callbacks) => {
          queueMicrotask(() => {
            callbacks.onData({
              type: "done",
              result: { ok: true, pid: pid++, endpoint: "http://127.0.0.1:8094" },
            });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: {
        mutate: () => {
          removeModelHostState({ name: "mlx-host-smoke" }, resolvedRuntimeEnv);
          return Promise.resolve({ ok: true });
        },
      },
      modelHostStatus: {
        query: () =>
          Promise.resolve({
            state: readModelHostState({ name: "mlx-host-smoke" }, resolvedRuntimeEnv)
              ? "Running"
              : "Stopped",
            pid: readModelHostState({ name: "mlx-host-smoke" }, resolvedRuntimeEnv)?.pid ?? null,
          }),
      },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    const manifest: ModelHostManifest = {
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name: "mlx-host-smoke" },
      spec: {
        engine: "omlx",
        node: "local",
        enabled: true,
        binary: fakeBinary,
        endpoint: { host: "127.0.0.1", port: 8094 },
        hostedModels: [{ rel: "mlx-community/Qwen3-8B-MLX-4bit" }],
        extraArgs: [],
        restartPolicy: "Always",
        timeoutSeconds: 60,
      },
    };

    try {
      process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir;
      await Bun.write(fakeBinary, "");

      const applied = await applyManifest({
        manifest,
        workloadsDir,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: runtimeDir },
        getClient: () => client,
      });

      expect(applied.ok).toBe(true);
      if (!applied.ok) return;

      saveModelHost(manifest, workloadsDir);

      expect(listModelHosts(workloadsDir).map((m) => m.metadata.name)).toEqual(["mlx-host-smoke"]);

      const disabled = await setWorkloadEnabledWithDeps("mlx-host-smoke", false, {
        loadModelHostByName: (name: string) => {
          const found = listModelHosts(workloadsDir).find((m) => m.metadata.name === name);
          if (!found) throw new Error(`missing modelhost ${name}`);
          return found;
        },
        saveModelHost: (m) => saveModelHost(m, workloadsDir),
        getNodeClientByName: () => client as never,
      });
      expect(disabled.code).toBe(0);
      expect(readModelHostState({ name: "mlx-host-smoke" }, resolvedRuntimeEnv)).toBeNull();

      removeModelHostState({ name: "mlx-host-smoke" }, resolvedRuntimeEnv);

      const reconciled = await reconcileOnce({
        workloadsDir,
        getClient: () => client,
      });

      expect(reconciled.errors).toBe(0);
      expect(reconciled.reports.find((r) => r.name === "mlx-host-smoke")?.action).toBeOneOf([
        "started",
        "restarted",
        "unchanged",
      ]);
    } finally {
      if (previousRuntimeDir === undefined) delete process.env["LOCAL_AI_RUNTIME_DIR"];
      else process.env["LOCAL_AI_RUNTIME_DIR"] = previousRuntimeDir;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost rejects when supervisor headroom check fails before launch", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-supervisor-"));
    try {
      const workloadsDir = join(tmp, "workloads");
      const manifest: ModelHostManifest = {
        apiVersion: "llamactl/v1",
        kind: "ModelHost",
        metadata: { name: "mlx-host-big" },
        spec: {
          engine: "omlx",
          node: "local",
          enabled: true,
          binary: "/usr/bin/true",
          endpoint: { host: "127.0.0.1", port: 18094 },
          resources: { expectedMemoryGiB: 12 },
          hostedModels: [{ rel: "mlx-community/big-model" }],
          extraArgs: [],
          restartPolicy: "Always",
          timeoutSeconds: 60,
        },
      };

      let launchCalled = false;
      const client: WorkloadClient = {
        ...makeModelRunClient(),
        modelHostStart: {
          subscribe: (_input, callbacks) => {
            launchCalled = true;
            queueMicrotask(() => {
              callbacks.onComplete();
            });
            return { unsubscribe: () => undefined };
          },
        },
      };

      const result = await applyOneModelHost(manifest, () => client, undefined, {
        workloadsDir,
        supervisor: { currentFreeGiB: 18, headroomMinGiB: 8, safetyFactor: 1.3 },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("projected_free_below_headroom");
      expect(launchCalled).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost charges residentGiB-only hosts in the supervisor headroom check", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-supervisor-"));
    try {
      const workloadsDir = join(tmp, "workloads");
      const manifest: ModelHostManifest = {
        apiVersion: "llamactl/v1",
        kind: "ModelHost",
        metadata: { name: "mlx-host-resident" },
        spec: {
          engine: "omlx",
          node: "local",
          enabled: true,
          binary: "/usr/bin/true",
          endpoint: { host: "127.0.0.1", port: 18094 },
          resources: { residentGiB: 12 },
          hostedModels: [{ rel: "mlx-community/big-model" }],
          extraArgs: [],
          restartPolicy: "Always",
          timeoutSeconds: 60,
        },
      };

      let launchCalled = false;
      const client: WorkloadClient = {
        ...makeModelRunClient(),
        modelHostStart: {
          subscribe: (_input, callbacks) => {
            launchCalled = true;
            queueMicrotask(() => {
              callbacks.onComplete();
            });
            return { unsubscribe: () => undefined };
          },
        },
      };

      const result = await applyOneModelHost(manifest, () => client, undefined, {
        workloadsDir,
        supervisor: { currentFreeGiB: 18, headroomMinGiB: 8, safetyFactor: 1.3 },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("projected_free_below_headroom");
      expect(launchCalled).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("auto placement writes manifest to chosen node before apply", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelrun-placement-"));
    const dbPath = join(tmp, "cluster.db");
    const journalPath = join(tmp, "fleet-placement-journal.jsonl");
    const now = Date.now();
    writeClusterSnapshot(dbPath, "node-a", new Date(now - 20_000).toISOString(), 7000, [
      { name: "alpha", models: [] },
    ]);
    writeClusterSnapshot(dbPath, "node-b", new Date(now - 10_000).toISOString(), 12000, [
      { name: "beta", models: ["qwen3.6-35b-MTP-Q4_0-Q6_K.gguf"] },
    ]);

    const result = await applyManifest({
      manifest: modelRunManifestForPlacement(),
      getClient: () => makePlacementClient(),
      workloadsDir: tmp,
      placement: { dbPath, journalPath, headroomMinMb: 512 },
    });

    if (!result.ok) console.error("ERROR:", result);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe("ModelRun");
    if (result.kind !== "ModelRun") return;
    expect(result.manifest.spec.node).toBe("node-b");

    const lines = fs
      .readFileSync(journalPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(parseJournalEntry);
    const placement = lines.find((entry) => entry.kind === "fleet-placement");
    const transition = lines.find((entry) => entry.kind === "fleet-transition");
    expect(placement).toBeDefined();
    expect(placement?.decision?.chosenNode).toBe("node-b");
    expect(Array.isArray(placement?.decision?.scores)).toBe(true);
    expect(placement?.decision?.scores).toHaveLength(2);
    expect(transition?.kind).toBe("fleet-transition");
    expect(transition?.subject).toBe("qwen-run");
    expect(transition?.to).toBe("node-b");
    expect(transition?.signal).toBe("placement");
    rmSync(tmp, { recursive: true, force: true });
  });

  test("explicit node does not trigger auto placement", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelrun-placement-explicit-"));
    const result = await applyManifest({
      manifest: modelRunManifestForPlacement({
        node: "mac-mini",
        placement: undefined,
      }),
      workloadsDir: tmp,
      getClient: () => makePlacementClient(),
      placement: { dbPath: join(tmp, "does-not-exist.db") },
    });

    if (!result.ok) console.error("ERROR:", result);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe("ModelRun");
    if (result.kind !== "ModelRun") return;
    expect(result.manifest.spec.node).toBe("mac-mini");
    rmSync(tmp, { recursive: true, force: true });
  });

  test("placement:auto with explicit node bypasses scheduler", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelrun-placement-explicit-auto-"));
    const result = await applyManifest({
      manifest: modelRunManifestForPlacement({
        node: "mac-mini",
        placement: "auto",
      }),
      workloadsDir: tmp,
      getClient: () => makePlacementClient(),
      placement: { dbPath: join(tmp, "does-not-exist.db") },
    });

    if (!result.ok) console.error("ERROR:", result);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe("ModelRun");
    if (result.kind !== "ModelRun") return;
    expect(result.manifest.spec.node).toBe("mac-mini");
    rmSync(tmp, { recursive: true, force: true });
  });

  test("pinned placement does not trigger scheduler", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelrun-placement-pinned-"));
    const result = await applyManifest({
      manifest: modelRunManifestForPlacement({
        node: "auto",
        placement: "pinned",
      }),
      workloadsDir: tmp,
      getClient: () => makePlacementClient(),
      placement: { dbPath: join(tmp, "does-not-exist.db") },
    });

    if (!result.ok) console.error("ERROR:", result);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe("ModelRun");
    if (result.kind !== "ModelRun") return;
    expect(result.manifest.spec.node).toBe("auto");
    rmSync(tmp, { recursive: true, force: true });
  });

  test("no viable placement returns error before apply", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelrun-placement-none-"));
    const dbPath = join(tmp, "cluster.db");
    writeClusterSnapshot(dbPath, "node-a", new Date(Date.now() - 10_000).toISOString(), 200, [
      { name: "alpha", models: [] },
    ]);

    const result = await applyManifest({
      manifest: modelRunManifestForPlacement(),
      workloadsDir: tmp,
      placement: {
        dbPath,
        headroomMinMb: 512,
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("no viable placement node");
    rmSync(tmp, { recursive: true, force: true });
  });

  // #277 C-2: a streamed ModelHost declares residentGiB + diskBackedGiB instead
  // of expectedMemoryGiB; admission must charge the resident figure, not the
  // 2x weights-on-disk fallback.
  test("applyOneModelHost admits a streamed ModelHost on its declared residentGiB", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-streamed-"));
    const workloadsDir = join(tmp, "workloads");
    const modelsDir = join(tmp, "models");
    const streamedResources: { residentGiB: number; diskBackedGiB: number } = {
      residentGiB: 100,
      diskBackedGiB: 103,
    };
    const baseManifest = makeModelHostManifest("mlx-host-streamed", 1);
    const manifest = {
      ...baseManifest,
      spec: { ...baseManifest.spec, resources: streamedResources },
    };
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (_input, callbacks) => {
          queueMicrotask(() => {
            callbacks.onData({
              type: "done",
              result: { ok: true, pid: 123, state: "Running" },
            });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 123 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    try {
      fs.mkdirSync(workloadsDir, { recursive: true });
      const weightsDir = join(modelsDir, "mlx-community", "mlx-host-streamed");
      fs.mkdirSync(weightsDir, { recursive: true });
      const weights = join(weightsDir, "weights.bin");
      fs.writeFileSync(weights, "");
      fs.truncateSync(weights, 60 * 1024 ** 3);

      const result = await applyManifest({
        manifest,
        workloadsDir,
        getNodeBudgetGiB: () => 110,
        getClient: () => client,
        spawn: spawnStub,
        env: {
          ...process.env,
          LOCAL_AI_RUNTIME_DIR: tmp,
          LLAMA_CPP_MODELS: modelsDir,
          LLAMACTL_WORKLOADS_DIR: workloadsDir,
        },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("applyOneModelHost charges an incumbent's residentGiB against the node budget", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-incumbent-resident-"));
    const workloadsDir = join(tmp, "workloads");
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (_input, callbacks) => {
          queueMicrotask(() => {
            callbacks.onData({
              type: "done",
              result: { ok: true, pid: 123, state: "Running" },
            });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 123 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };

    try {
      saveModelHost(makeModelHostManifest("mlx-host-a", 6), workloadsDir);
      // Raw YAML on purpose: saveModelHost would re-parse through the schema and
      // drop the not-yet-declared memory fields before they ever hit disk.
      fs.writeFileSync(
        join(workloadsDir, "mlx-host-b.yaml"),
        stringifyYaml({
          apiVersion: "llamactl/v1",
          kind: "ModelHost",
          metadata: { name: "mlx-host-b" },
          spec: {
            engine: "omlx",
            node: "local",
            enabled: true,
            binary: "/usr/bin/true",
            endpoint: { host: "127.0.0.1", port: 18094 },
            hostedModels: [{ rel: "mlx-community/ghost-incumbent-b" }],
            extraArgs: [],
            restartPolicy: "Always",
            timeoutSeconds: 60,
            resources: { residentGiB: 6, diskBackedGiB: 40 },
          },
        }),
      );
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-c", 6),
        workloadsDir,
        getNodeBudgetGiB: () => 16,
        getClient: () => client,
        spawn: spawnStub,
        env: {
          ...process.env,
          LOCAL_AI_RUNTIME_DIR: tmp,
          LLAMACTL_WORKLOADS_DIR: workloadsDir,
        },
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain("would reserve 18.0 GiB");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // #277 DF-04: residencyAdmission lands with the fix, so the option is passed
  // through a Parameters cast — the file still typechecks at base and each
  // case fails by assertion once applyManifest ignores it.
  function makeResidencyAdmissionClient(): {
    client: WorkloadClient;
    startSubscribes: { count: number };
  } {
    const startSubscribes = { count: 0 };
    const client: WorkloadClient = {
      serverStatus: {
        query: () =>
          Promise.resolve({
            state: "down",
            rel: null,
            extraArgs: [],
            pid: null,
            host: null,
            port: null,
            binary: null,
            endpoint: "",
          }),
      },
      serverStop: { mutate: () => Promise.resolve({ ok: true }) },
      serverStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      modelHostStart: {
        subscribe: (_input, callbacks) => {
          startSubscribes.count += 1;
          queueMicrotask(() => {
            callbacks.onData({
              type: "done",
              result: { ok: true, pid: 123, state: "Running" },
            });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
      modelHostStop: { mutate: () => Promise.resolve({ ok: true }) },
      modelHostStatus: { query: () => Promise.resolve({ state: "Running", pid: 123 }) },
      rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
      rpcServerStop: { mutate: () => Promise.resolve({ ok: true }) },
      rpcServerDoctor: {
        query: () => Promise.resolve({ ok: true, path: null, llamaCppBin: null }),
      },
    };
    return { client, startSubscribes };
  }

  const ENVELOPE_KEY_INPUT: MemoryCalibrationKey = {
    artifactRevision: "rev-a",
    engine: "omlx",
    engineBuild: "b1",
    ctx: 8192,
    kvType: "f16",
    speculative: { mode: "none" },
    prefillBatch: 512,
    concurrency: 1,
  };
  const ENVELOPE_KEY = memoryCalibrationKey(ENVELOPE_KEY_INPUT)!;
  const ENVELOPE_NOW_MS = 1_700_000_000_000;

  const measuredEnvelopeGiB = (gib: number): MeasuredEnvelope => {
    const processBytes = gib * 1024 ** 3 - 1024 ** 3;
    const sample = (observedAtMs: number): CalibrationSample => ({
      status: "ok",
      source: "synthetic",
      observedAtMs,
      processBytes,
      processDeviceBytes: 1024 ** 3,
      sharedDeviceBytes: null,
    });
    const envelope = calibrateMeasuredEnvelope({
      key: ENVELOPE_KEY_INPUT,
      samples: [sample(ENVELOPE_NOW_MS - 2), sample(ENVELOPE_NOW_MS - 1), sample(ENVELOPE_NOW_MS)],
      options: { minSamples: 3, overheadFraction: 0 },
    });
    expect(envelope.known).toBe(true);
    if (envelope.known) expect(envelope.envelopeBytes).toBe(gib * 1024 ** 3);
    return envelope;
  };

  test("durable calibration reaches local ModelHost admission only for its fresh exact identity", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-durable-calibration-"));
    const calibrationStorePath = join(tmp, "calibrations.sqlite");
    const { client, startSubscribes } = makeResidencyAdmissionClient();
    try {
      expect(
        recordMeasuredMemoryCalibration(
          {
            key: ENVELOPE_KEY_INPUT,
            samples: [
              {
                status: "ok",
                source: "fixture",
                observedAtMs: ENVELOPE_NOW_MS,
                processBytes: 2 * 1024 ** 3,
                processDeviceBytes: 18 * 1024 ** 3,
                sharedDeviceBytes: 100 * 1024 ** 3,
              },
            ],
            options: { minSamples: 1, overheadFraction: 0 },
          },
          calibrationStorePath,
        ),
      ).toMatchObject({ ok: true, recorded: true });

      async function apply(
        name: string,
        key: string,
        nowMs: number,
        node = "local",
      ): Promise<Awaited<ReturnType<typeof applyManifest>>> {
        const manifest = makeModelHostManifest(name, 6);
        const residencyAdmission: NonNullable<
          Parameters<typeof applyManifest>[0]["residencyAdmission"]
        > = {
          getNodeResidencyPolicy: () => ({}),
          getMeasuredEnvelope: () => null,
          getCandidateCalibrationKey: () => key,
          nowMs: () => nowMs,
          maxAgeMs: 1000,
          calibrationStorePath,
        };
        return await applyManifest({
          manifest: { ...manifest, spec: { ...manifest.spec, node } },
          getClient: () => client,
          getNodeBudgetGiB: () => 16,
          workloadsDir: join(tmp, "workloads"),
          env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
          residencyAdmission,
        });
      }

      const fresh = await apply("calibration-match", ENVELOPE_KEY, ENVELOPE_NOW_MS + 1000);
      expect(fresh).toMatchObject({ ok: false, reason: "BudgetExceeded" });
      if (!fresh.ok) expect(fresh.error).toContain("20.0 GiB");
      expect(startSubscribes.count).toBe(0);

      const mismatched = memoryCalibrationKey({ ...ENVELOPE_KEY_INPUT, ctx: 16384 })!;
      expect(await apply("calibration-mismatch", mismatched, ENVELOPE_NOW_MS)).toMatchObject({
        ok: true,
      });
      expect(await apply("calibration-stale", ENVELOPE_KEY, ENVELOPE_NOW_MS + 1001)).toMatchObject({
        ok: true,
      });
      expect(
        await apply("calibration-remote", ENVELOPE_KEY, ENVELOPE_NOW_MS, "peer"),
      ).toMatchObject({ ok: true });
      expect(startSubscribes.count).toBe(3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("ModelHost admission charges a measured envelope above the declared value under a NodeRun residency policy", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-measured-"));
    const { client, startSubscribes } = makeResidencyAdmissionClient();
    try {
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-measured", 6),
        workloadsDir: join(tmp, "workloads"),
        getNodeBudgetGiB: () => 16,
        getClient: () => client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
        residencyAdmission: {
          getNodeResidencyPolicy: () => ({}),
          getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
          getCandidateCalibrationKey: () => ENVELOPE_KEY,
          nowMs: () => ENVELOPE_NOW_MS,
        },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("'mlx-host-measured' (20.0 GiB)");
        expect(result.error).toContain("Budget is 16.0 GiB");
      }
      expect(startSubscribes.count).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("measured-envelope admission is inert without a policy or when the option is absent", async () => {
    const envelopeSpy = mock(() => measuredEnvelopeGiB(20));

    // Arm 1 — a NodeRun residency policy is present: the measured envelope is
    // charged and refuses the apply past the node budget.
    const tmpPolicy = mkdtempSync(join(tmpdir(), "llamactl-modelhost-env-policy-"));
    const policyArm = makeResidencyAdmissionClient();
    try {
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-env-policy", 6),
        workloadsDir: join(tmpPolicy, "workloads"),
        getNodeBudgetGiB: () => 16,
        getClient: () => policyArm.client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpPolicy },
        residencyAdmission: {
          getNodeResidencyPolicy: () => ({}),
          getMeasuredEnvelope: envelopeSpy,
          getCandidateCalibrationKey: () => ENVELOPE_KEY,
          nowMs: () => ENVELOPE_NOW_MS,
        },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("'mlx-host-env-policy' (20.0 GiB)");
        expect(result.error).toContain("Budget is 16.0 GiB");
      }
      expect(policyArm.startSubscribes.count).toBe(0);
    } finally {
      rmSync(tmpPolicy, { recursive: true, force: true });
    }

    // Arm 2 — no residency policy on the node: admission stays on the declared
    // charge and the envelope is never even read.
    const tmpNoPolicy = mkdtempSync(join(tmpdir(), "llamactl-modelhost-env-nopolicy-"));
    const noPolicyArm = makeResidencyAdmissionClient();
    const keySpy = mock(() => ENVELOPE_KEY);
    let admittedShape: { ok: true; kind: "ModelHost"; pid: number | null } | null = null;
    try {
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-env-nopolicy", 6),
        workloadsDir: join(tmpNoPolicy, "workloads"),
        getNodeBudgetGiB: () => 16,
        getClient: () => noPolicyArm.client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpNoPolicy },
        residencyAdmission: {
          getNodeResidencyPolicy: () => null,
          getMeasuredEnvelope: envelopeSpy,
          getCandidateCalibrationKey: keySpy,
          nowMs: () => ENVELOPE_NOW_MS,
        },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      if (result.ok && result.kind === "ModelHost") {
        admittedShape = { ok: result.ok, kind: result.kind, pid: result.pid };
      }
      expect(admittedShape).not.toBeNull();
      expect(noPolicyArm.startSubscribes.count).toBe(1);
      expect(envelopeSpy).toHaveBeenCalledTimes(1);
      expect(keySpy).not.toHaveBeenCalled();
    } finally {
      rmSync(tmpNoPolicy, { recursive: true, force: true });
    }

    // Arm 3 — residencyAdmission omitted entirely: same outcome as arm 2.
    const tmpAbsent = mkdtempSync(join(tmpdir(), "llamactl-modelhost-env-absent-"));
    const absentArm = makeResidencyAdmissionClient();
    try {
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-env-absent", 6),
        workloadsDir: join(tmpAbsent, "workloads"),
        getNodeBudgetGiB: () => 16,
        getClient: () => absentArm.client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpAbsent },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      const absentShape =
        result.ok && result.kind === "ModelHost"
          ? { ok: result.ok, kind: result.kind, pid: result.pid }
          : null;
      expect(absentShape).toEqual(admittedShape);
      expect(absentArm.startSubscribes.count).toBe(1);
    } finally {
      rmSync(tmpAbsent, { recursive: true, force: true });
    }

    expect(envelopeSpy).toHaveBeenCalledTimes(1);
  });

  test("declared residentGiB is maxed with the measured envelope", async () => {
    const streamedHost = (
      name: string,
      resources: { residentGiB: number; diskBackedGiB: number },
    ): ModelHostManifest => {
      const base = makeModelHostManifest(name, 1);
      return { ...base, spec: { ...base.spec, resources } };
    };

    // env(20) above residentGiB 6 refuses past the 16 GiB budget.
    const tmpOver = mkdtempSync(join(tmpdir(), "llamactl-modelhost-env-over-"));
    const overArm = makeResidencyAdmissionClient();
    try {
      const result = await applyManifest({
        manifest: streamedHost("mlx-host-env-over", { residentGiB: 6, diskBackedGiB: 40 }),
        workloadsDir: join(tmpOver, "workloads"),
        getNodeBudgetGiB: () => 16,
        getClient: () => overArm.client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpOver },
        residencyAdmission: {
          getNodeResidencyPolicy: () => ({}),
          getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
          getCandidateCalibrationKey: () => ENVELOPE_KEY,
          nowMs: () => ENVELOPE_NOW_MS,
        },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("(20.0 GiB)");
        expect(result.error).toContain("Budget is 16.0 GiB");
      }
      expect(overArm.startSubscribes.count).toBe(0);
    } finally {
      rmSync(tmpOver, { recursive: true, force: true });
    }

    // env(4) below residentGiB 12 stays admitted — the envelope never lowers
    // the declared resident charge.
    const tmpUnder = mkdtempSync(join(tmpdir(), "llamactl-modelhost-env-under-"));
    const underArm = makeResidencyAdmissionClient();
    try {
      const result = await applyManifest({
        manifest: streamedHost("mlx-host-env-under", { residentGiB: 12, diskBackedGiB: 40 }),
        workloadsDir: join(tmpUnder, "workloads"),
        getNodeBudgetGiB: () => 16,
        getClient: () => underArm.client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpUnder },
        residencyAdmission: {
          getNodeResidencyPolicy: () => ({}),
          getMeasuredEnvelope: () => measuredEnvelopeGiB(4),
          getCandidateCalibrationKey: () => ENVELOPE_KEY,
          nowMs: () => ENVELOPE_NOW_MS,
        },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(underArm.startSubscribes.count).toBe(1);
    } finally {
      rmSync(tmpUnder, { recursive: true, force: true });
    }
  });

  // #277 DF-04: applyOneModelHost must forward residencyAdmission into
  // applyModelHostManifest — dropping the pass-through admits the apply at
  // the declared 6 GiB instead of refusing on the measured 20 GiB envelope.
  test("applyOneModelHost passes residencyAdmission through and refuses a 20 GiB envelope on a 16 GiB budget (#277)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-one-env-"));
    const { client, startSubscribes } = makeResidencyAdmissionClient();
    try {
      const result = await applyOneModelHost(
        makeModelHostManifest("mlx-host-one-measured", 6),
        () => client,
        undefined,
        {
          workloadsDir: join(tmp, "workloads"),
          env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmp },
          getNodeBudgetGiB: () => 16,
          residencyAdmission: {
            getNodeResidencyPolicy: () => ({}),
            getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
            getCandidateCalibrationKey: () => ENVELOPE_KEY,
            nowMs: () => ENVELOPE_NOW_MS,
          },
        },
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("'mlx-host-one-measured' (20.0 GiB)");
      }
      expect(startSubscribes.count).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // #277 DF-04: the ModelHost budget check must forward the
  // residencyAdmission.maxAgeMs override into the measured-envelope freshness
  // check. Dropping the override (or hard-coding the 24h default) charges the
  // 2h-old envelope and wrongly refuses arm 1 (maxAgeMs 1h). Arm 2 (maxAgeMs
  // 3h) proves arm 1 is not vacuous: a forwarded wrong or zero value, or
  // ignoring the envelope whenever an override is present, fails it.
  test("applyOneModelHost forwards the residencyAdmission maxAgeMs override to the measured-envelope freshness check (#277)", async () => {
    const HOUR_MS = 60 * 60 * 1000;

    // Arm 1 — 2h-old envelope, 1h max age: the envelope is IGNORED and the
    // declared 6 GiB estimate admits.
    const tmpIgnored = mkdtempSync(join(tmpdir(), "llamactl-modelhost-maxage-ignored-"));
    const ignoredArm = makeResidencyAdmissionClient();
    try {
      const result = await applyOneModelHost(
        makeModelHostManifest("mlx-host-maxage-ignored", 6),
        () => ignoredArm.client,
        undefined,
        {
          workloadsDir: join(tmpIgnored, "workloads"),
          env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpIgnored },
          getNodeBudgetGiB: () => 16,
          residencyAdmission: {
            getNodeResidencyPolicy: () => ({}),
            getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
            getCandidateCalibrationKey: () => ENVELOPE_KEY,
            nowMs: () => ENVELOPE_NOW_MS + 2 * HOUR_MS,
            maxAgeMs: HOUR_MS,
          },
        },
      );

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(ignoredArm.startSubscribes.count).toBe(1);
    } finally {
      rmSync(tmpIgnored, { recursive: true, force: true });
    }

    // Arm 2 — 2h-old envelope, 3h max age: the envelope is USED and refused at
    // the measured 20 GiB, proving arm 1 was not vacuous.
    const tmpUsed = mkdtempSync(join(tmpdir(), "llamactl-modelhost-maxage-used-"));
    const usedArm = makeResidencyAdmissionClient();
    try {
      const result = await applyOneModelHost(
        makeModelHostManifest("mlx-host-maxage-used", 6),
        () => usedArm.client,
        undefined,
        {
          workloadsDir: join(tmpUsed, "workloads"),
          env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpUsed },
          getNodeBudgetGiB: () => 16,
          residencyAdmission: {
            getNodeResidencyPolicy: () => ({}),
            getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
            getCandidateCalibrationKey: () => ENVELOPE_KEY,
            nowMs: () => ENVELOPE_NOW_MS + 2 * HOUR_MS,
            maxAgeMs: 3 * HOUR_MS,
          },
        },
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("'mlx-host-maxage-used' (20.0 GiB)");
        expect(result.error).toContain("Budget is 16.0 GiB");
      }
      expect(usedArm.startSubscribes.count).toBe(0);
    } finally {
      rmSync(tmpUsed, { recursive: true, force: true });
    }
  });

  // #277 DF-04: with no maxAgeMs override, admission falls back to the 24h
  // DEFAULT_MEASURED_ENVELOPE_MAX_AGE_MS with a strict `>` staleness test.
  // Arm 1 (exactly 24h old) fails if the test becomes `>=` or the default
  // drops below 24h; arm 2 (24h+1ms old) fails if the default grows past 24h.
  test("applyOneModelHost applies the 24h default max age at the boundary when no maxAgeMs override is set (#277)", async () => {
    const HOUR_MS = 60 * 60 * 1000;

    // Arm 1 — exactly 24h old: still within the default, so USED and refused at
    // the measured 20 GiB.
    const tmpUsed = mkdtempSync(join(tmpdir(), "llamactl-modelhost-default-boundary-used-"));
    const usedArm = makeResidencyAdmissionClient();
    try {
      const result = await applyOneModelHost(
        makeModelHostManifest("mlx-host-default-boundary-used", 6),
        () => usedArm.client,
        undefined,
        {
          workloadsDir: join(tmpUsed, "workloads"),
          env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpUsed },
          getNodeBudgetGiB: () => 16,
          residencyAdmission: {
            getNodeResidencyPolicy: () => ({}),
            getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
            getCandidateCalibrationKey: () => ENVELOPE_KEY,
            nowMs: () => ENVELOPE_NOW_MS + 24 * HOUR_MS,
          },
        },
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("'mlx-host-default-boundary-used' (20.0 GiB)");
        expect(result.error).toContain("Budget is 16.0 GiB");
      }
      expect(usedArm.startSubscribes.count).toBe(0);
    } finally {
      rmSync(tmpUsed, { recursive: true, force: true });
    }

    // Arm 2 — 24h+1ms old: past the default, so IGNORED and the declared 6 GiB
    // estimate admits.
    const tmpIgnored = mkdtempSync(join(tmpdir(), "llamactl-modelhost-default-boundary-ignored-"));
    const ignoredArm = makeResidencyAdmissionClient();
    try {
      const result = await applyOneModelHost(
        makeModelHostManifest("mlx-host-default-boundary-ignored", 6),
        () => ignoredArm.client,
        undefined,
        {
          workloadsDir: join(tmpIgnored, "workloads"),
          env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpIgnored },
          getNodeBudgetGiB: () => 16,
          residencyAdmission: {
            getNodeResidencyPolicy: () => ({}),
            getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
            getCandidateCalibrationKey: () => ENVELOPE_KEY,
            nowMs: () => ENVELOPE_NOW_MS + 24 * HOUR_MS + 1,
          },
        },
      );

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(ignoredArm.startSubscribes.count).toBe(1);
    } finally {
      rmSync(tmpIgnored, { recursive: true, force: true });
    }
  });

  test("ModelHost admission ignores a stale or key-mismatched measured envelope", async () => {
    // Control — fresh envelope with a matching candidate key is still charged:
    // the 20 GiB measurement refuses the apply past the 16 GiB budget, so the
    // fallback arms below are not vacuous.
    const tmpControl = mkdtempSync(join(tmpdir(), "llamactl-modelhost-env-control-"));
    const controlArm = makeResidencyAdmissionClient();
    try {
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-env-control", 6),
        workloadsDir: join(tmpControl, "workloads"),
        getNodeBudgetGiB: () => 16,
        getClient: () => controlArm.client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpControl },
        residencyAdmission: {
          getNodeResidencyPolicy: () => ({}),
          getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
          getCandidateCalibrationKey: () => ENVELOPE_KEY,
          nowMs: () => ENVELOPE_NOW_MS,
        },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("(20.0 GiB)");
      expect(controlArm.startSubscribes.count).toBe(0);
    } finally {
      rmSync(tmpControl, { recursive: true, force: true });
    }

    // Stale — measuredAtMs is ENVELOPE_NOW_MS and the injected clock is two
    // days later, past the 24h default max age: the envelope is ignored and
    // the declared 6 GiB estimate admits.
    const tmpStale = mkdtempSync(join(tmpdir(), "llamactl-modelhost-env-stale-"));
    const staleArm = makeResidencyAdmissionClient();
    try {
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-env-stale", 6),
        workloadsDir: join(tmpStale, "workloads"),
        getNodeBudgetGiB: () => 16,
        getClient: () => staleArm.client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpStale },
        residencyAdmission: {
          getNodeResidencyPolicy: () => ({}),
          getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
          getCandidateCalibrationKey: () => ENVELOPE_KEY,
          nowMs: () => ENVELOPE_NOW_MS + 2 * 24 * 60 * 60 * 1000,
        },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(staleArm.startSubscribes.count).toBe(1);
    } finally {
      rmSync(tmpStale, { recursive: true, force: true });
    }

    // Mismatch — the candidate workload calibrates under a different key, so
    // the measured envelope does not apply and admission falls back to the
    // declared estimate.
    const tmpMismatch = mkdtempSync(join(tmpdir(), "llamactl-modelhost-env-mismatch-"));
    const mismatchArm = makeResidencyAdmissionClient();
    try {
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-env-mismatch", 6),
        workloadsDir: join(tmpMismatch, "workloads"),
        getNodeBudgetGiB: () => 16,
        getClient: () => mismatchArm.client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpMismatch },
        residencyAdmission: {
          getNodeResidencyPolicy: () => ({}),
          getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
          getCandidateCalibrationKey: () => "other-key",
          nowMs: () => ENVELOPE_NOW_MS,
        },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(mismatchArm.startSubscribes.count).toBe(1);
    } finally {
      rmSync(tmpMismatch, { recursive: true, force: true });
    }

    // No key — the candidate reports no calibration key at all: the envelope
    // cannot be attributed to this workload and is ignored.
    const tmpNoKey = mkdtempSync(join(tmpdir(), "llamactl-modelhost-env-nokey-"));
    const noKeyArm = makeResidencyAdmissionClient();
    try {
      const result = await applyManifest({
        manifest: makeModelHostManifest("mlx-host-env-nokey", 6),
        workloadsDir: join(tmpNoKey, "workloads"),
        getNodeBudgetGiB: () => 16,
        getClient: () => noKeyArm.client,
        spawn: spawnStub,
        env: { ...process.env, LOCAL_AI_RUNTIME_DIR: tmpNoKey },
        residencyAdmission: {
          getNodeResidencyPolicy: () => ({}),
          getMeasuredEnvelope: () => measuredEnvelopeGiB(20),
          getCandidateCalibrationKey: () => null,
          nowMs: () => ENVELOPE_NOW_MS,
        },
      });

      if (!result.ok) console.error("ERROR:", result);
      expect(result.ok).toBe(true);
      expect(noKeyArm.startSubscribes.count).toBe(1);
    } finally {
      rmSync(tmpNoKey, { recursive: true, force: true });
    }
  });
});
