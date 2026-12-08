import type { ModelHostCondition } from "@llamactl/core/engines/conditions";

import {
  readControllerHostHistory,
  readModelHostRuntimeStatus,
} from "@llamactl/core/engines/conditions";
import { resolveEnv } from "@llamactl/core/env";
// Part of #519: every residency-policy evict refusal (EvictMinResidency,
// EvictCooldown and their fail-closed Unknown arms) must surface a typed
// `residencyPolicyReason` on the reconcile report and, for ModelHost
// replacements, record the same typed reason on its ReconcileError condition
// instead of the generic ApplyFailed. At the pinned base the evict gates in
// apply.ts already refuse correctly, but reconcileModelRun drops the refusal
// reason (only admission reasons ride the report) and hostApplyFailureExtra
// falls back to "ApplyFailed" — so R1-R8 fail by assertion at the base while
// the G1-G4 guards (refusals outside the policy, disabled gates, the M7
// BudgetExceeded path and the apply.ts wording the parser depends on) pass at
// base and must keep passing after the fix.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import type { WorkloadClient } from "../../src/workload/apply.js";
import type { ModelHostManifest } from "../../src/workload/modelhost-schema.js";
import type { ReconcileNodeReport, ReconcileResult } from "../../src/workload/reconciler.js";
import type { ModelRun } from "../../src/workload/schema.js";

import {
  openResidencyOperationStore,
  readResidencyStoreSnapshot,
} from "../../src/residency/store.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { saveModelHost } from "../../src/workload/modelhost-store.js";
import { NodeRunSchema } from "../../src/workload/noderun-schema.js";
import { saveNodeRun } from "../../src/workload/noderun-store.js";
import { reconcileOnce } from "../../src/workload/reconciler.js";
import { saveWorkload } from "../../src/workload/store.js";

type WorkloadState = { up: boolean; rel: string; args: string[] };
type WorkloadStateMap = Map<string, WorkloadState>;

function makeClient(state: WorkloadStateMap): WorkloadClient {
  return {
    serverStatus: {
      query: ({ workload }): ReturnType<WorkloadClient["serverStatus"]["query"]> => {
        const s = state.get(workload);
        return Promise.resolve(
          s
            ? {
                state: "up",
                pid: 1,
                rel: s.rel,
                extraArgs: s.args,
                host: "127.0.0.1",
                port: 8181,
                binary: null,
                endpoint: "http://127.0.0.1:8181",
              }
            : {
                state: "down",
                pid: null,
                rel: null,
                extraArgs: [],
                host: null,
                port: null,
                binary: null,
                endpoint: "http://127.0.0.1:8181",
              },
        );
      },
    },
    serverStop: {
      mutate: ({ workload }): Promise<{ stopped: boolean }> => {
        state.delete(workload);
        return Promise.resolve({ stopped: true });
      },
    },
    serverStart: {
      subscribe: ({ workload, target, extraArgs }, callbacks): { unsubscribe: () => undefined } => {
        state.set(workload, { up: true, rel: target, args: extraArgs ?? [] });
        queueMicrotask(() => {
          callbacks.onData({
            type: "done",
            result: { ok: true, pid: 100, endpoint: "http://127.0.0.1:8181" },
          });
          callbacks.onComplete();
        });
        return { unsubscribe: () => undefined };
      },
    },
    modelHostStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
    modelHostStop: { mutate: () => Promise.resolve({ stopped: true }) },
    modelHostStatus: { query: () => Promise.resolve({ state: "Stopped", pid: null }) },
    rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
    rpcServerStop: { mutate: () => Promise.resolve({ stopped: true }) },
    rpcServerDoctor: { query: () => Promise.resolve({ ok: true, path: "", llamaCppBin: "" }) },
  };
}

type UnsubscribableLike = ReturnType<WorkloadClient["serverStart"]["subscribe"]>;

const mkManifest = (
  name: string,
  overrides: Partial<{
    annotations: Record<string, string>;
    enabled: boolean;
    port: number;
    ram: number;
    node: string;
  }> = {},
): ModelRun => ({
  apiVersion: "llamactl/v1",
  kind: "ModelRun",
  metadata: { name, labels: {}, annotations: overrides.annotations ?? {} },
  spec: {
    node: overrides.node ?? "local",
    enabled: overrides.enabled ?? true,
    target: { kind: "rel", value: `${name}.gguf` },
    extraArgs: [],
    workers: [],
    restartPolicy: "Always",
    gateway: false,
    allowExternalBind: false,
    timeoutSeconds: 60,
    endpoint: { host: "127.0.0.1", port: overrides.port ?? 8181 },
    resources: { expectedMemoryGiB: overrides.ram ?? 8 },
  },
});

function mkModelHostManifest(
  name: string,
  evict: string | undefined,
  binary: string,
  overrides: Partial<{ node: string; expectedMemoryGiB: number }> = {},
): ModelHostManifest {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: {
      name,
      ...(evict !== undefined ? { annotations: { "llamactl.io/evict": evict } } : {}),
    },
    spec: {
      engine: "omlx",
      node: overrides.node ?? "local",
      enabled: true,
      binary,
      endpoint: { host: "127.0.0.1", port: 18094 },
      hostedModels: [{ rel: `${name}.gguf` }],
      ...(overrides.expectedMemoryGiB !== undefined
        ? { resources: { expectedMemoryGiB: overrides.expectedMemoryGiB } }
        : {}),
      extraArgs: [],
      restartPolicy: "Always",
      timeoutSeconds: 60,
    },
  };
}

// Adds a residencyStatus.query to a WorkloadClient fake. The payload is
// unknown and the wrapper is cast, so a case whose read rejects or whose
// report field is missing fails by assertion, never by a type error.
function withRemoteStatus(
  client: WorkloadClient,
  respond: () => unknown,
): { client: WorkloadClient; calls: { count: number } } {
  const calls = { count: 0 };
  const wrapped = {
    ...client,
    residencyStatus: {
      query: (_input: unknown, _opts?: unknown): Promise<unknown> => {
        calls.count += 1;
        return Promise.resolve(respond());
      },
    },
  };
  return { client: wrapped as unknown as WorkloadClient, calls };
}

// Walks a residency_states row unavailable -> downloaded -> loading ->
// warming -> ready, every hop stamped atMs, so the ready row's updatedAtMs
// is the load time minResidencySeconds measures against.
function seedReadyLifecycle(storePath: string, model: string, readyAtMs: number): void {
  seedLifecycle(storePath, model, readyAtMs, ["downloaded", "loading", "warming", "ready"]);
}

type LifecycleHop = "downloaded" | "loading" | "warming" | "ready";

function seedLifecycle(
  storePath: string,
  model: string,
  atMs: number,
  hops: readonly LifecycleHop[],
): void {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({ ownerId: "seed", incarnation: "seed" });
    let expectedVersion = 0;
    for (const to of hops) {
      const result = store.transitionResidencyState({
        fenceToken: fence.fenceToken,
        model,
        to,
        expectedVersion,
        nowMs: atMs,
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expectedVersion = result.record.version;
      }
    }
  } finally {
    store.close();
  }
}

// Records a succeeded profile-switch:local operation, the row the
// switchCooldownSeconds gate reads back from the victim node's store.
function seedSwitchFor(path: string, node: string, atMs: number): void {
  const key = `profile-switch:${node}`;
  const operationId = `op-switch-${node}-${String(atMs)}`;
  const store = openResidencyOperationStore({ path });
  try {
    const fence = store.claimOwnership({ ownerId: "seed-switch", incarnation: "seed" });
    const begun = store.beginOperation({
      fenceToken: fence.fenceToken,
      operationId,
      model: key,
      targetState: "profile:chat",
      desiredRevision: 0,
      reservationGiB: 0,
      nowMs: atMs,
    });
    expect(begun.ok).toBe(true);
    if (!begun.ok) {
      throw new Error(`seed switch begin failed: ${begun.reason}`);
    }
    const finished = store.finishOperation({
      fenceToken: fence.fenceToken,
      operationId,
      expectedVersion: begun.record.version,
      nowMs: atMs,
      outcome: "succeeded",
    });
    expect(finished).toEqual({ ok: true });
  } finally {
    store.close();
  }
  const snapshot = readResidencyStoreSnapshot(path);
  expect(snapshot.present).toBe(true);
  if (!snapshot.present || "error" in snapshot) {
    throw new Error(`expected a readable seeded switch store at ${path}`);
  }
  expect(snapshot.lastSucceededAtMs?.[key]).toBe(atMs);
}

function seedSwitch(path: string, atMs: number): void {
  seedSwitchFor(path, "local", atMs);
}

// Saves a NodeRun manifest; residencyByName in reconcileOnce keys on
// metadata.name, so `name` is the lookup key the reconciler's
// getNodeResidency(nodeName) resolves against.
function saveNodeRunPolicy(
  workloadsDir: string,
  name: string,
  spec: {
    node: string;
    memoryGiB?: number;
    minResidencySeconds?: number;
    switchCooldownSeconds?: number;
  },
): void {
  saveNodeRun(
    NodeRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "NodeRun",
      metadata: { name },
      spec: {
        node: spec.node,
        infra: [],
        ...(spec.memoryGiB !== undefined ? { budget: { memoryGiB: spec.memoryGiB } } : {}),
        ...(spec.minResidencySeconds !== undefined || spec.switchCooldownSeconds !== undefined
          ? {
              residency: {
                ...(spec.minResidencySeconds !== undefined
                  ? { minResidencySeconds: spec.minResidencySeconds }
                  : {}),
                ...(spec.switchCooldownSeconds !== undefined
                  ? { switchCooldownSeconds: spec.switchCooldownSeconds }
                  : {}),
              },
            }
          : {}),
      },
    }),
    workloadsDir,
  );
}

interface ReconcileFixture {
  tmp: string;
  workloadsDir: string;
  client: WorkloadClient;
  stops: string[];
  starts: string[];
}

// The standard ModelRun fixture: victim 'a' saved and up in the fake state,
// 'b' saved with llamactl.io/evict: a on a distinct port, then one
// reconcileOnce pass filtered to 'b'.
async function inReconcileCase(
  fn: (fixture: ReconcileFixture) => Promise<void>,
  victimNode = "local",
): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-policy-reason-run-"));
  const prevRuntimeDir = process.env["LOCAL_AI_RUNTIME_DIR"];
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  try {
    const workloadsDir = join(tmp, "workloads");
    saveWorkload(mkManifest("a", { node: victimNode }), workloadsDir);
    saveWorkload(
      mkManifest("b", { annotations: { "llamactl.io/evict": "a" }, port: 8090 }),
      workloadsDir,
    );
    const state: WorkloadStateMap = new Map([["a", { up: true, rel: "a.gguf", args: [] }]]);
    const stops: string[] = [];
    const starts: string[] = [];
    const base = makeClient(state);
    const client: WorkloadClient = {
      ...base,
      serverStop: {
        mutate: (input): Promise<unknown> => {
          stops.push(input.workload);
          return base.serverStop.mutate(input);
        },
      },
      serverStart: {
        subscribe: (input, callbacks): UnsubscribableLike => {
          starts.push(input.workload);
          return base.serverStart.subscribe(input, callbacks);
        },
      },
    };
    await fn({ tmp, workloadsDir, client, stops, starts });
  } finally {
    if (prevRuntimeDir === undefined) {
      Reflect.deleteProperty(process.env, "LOCAL_AI_RUNTIME_DIR");
    } else {
      process.env["LOCAL_AI_RUNTIME_DIR"] = prevRuntimeDir;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

interface HostReconcileFixture {
  tmp: string;
  workloadsDir: string;
  binary: string;
  client: WorkloadClient;
  stops: string[];
  starts: string[];
  hostStops: string[];
  hostStarts: string[];
}

// The ModelHost fixture: victim ModelRun 'a' saved and up, a fake engine
// binary, and a recording client that watches serverStop/serverStart and
// modelHostStop/modelHostStart. The filter only narrows ModelRuns, so each
// case runs in this dir of its own with just the victim plus its own
// replacement host.
async function inHostReconcileCase(
  fn: (fixture: HostReconcileFixture) => Promise<void>,
): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-policy-reason-mh-"));
  const prevRuntimeDir = process.env["LOCAL_AI_RUNTIME_DIR"];
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  try {
    const workloadsDir = join(tmp, "workloads");
    saveWorkload(mkManifest("a"), workloadsDir);
    const binary = join(tmp, "omlx");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    const state: WorkloadStateMap = new Map([["a", { up: true, rel: "a.gguf", args: [] }]]);
    const stops: string[] = [];
    const starts: string[] = [];
    const hostStops: string[] = [];
    const hostStarts: string[] = [];
    const base = makeClient(state);
    const client: WorkloadClient = {
      ...base,
      serverStop: {
        mutate: (input): Promise<unknown> => {
          stops.push(input.workload);
          return base.serverStop.mutate(input);
        },
      },
      serverStart: {
        subscribe: (input, callbacks): UnsubscribableLike => {
          starts.push(input.workload);
          return base.serverStart.subscribe(input, callbacks);
        },
      },
      modelHostStop: {
        mutate: (input): Promise<unknown> => {
          hostStops.push(input.workload);
          return base.modelHostStop.mutate(input);
        },
      },
      modelHostStart: {
        subscribe: (input, callbacks): { unsubscribe: () => undefined } => {
          hostStarts.push(input.workload);
          queueMicrotask(() => {
            callbacks.onData({
              type: "done",
              result: { ok: true, pid: 12345, state: "Running" },
            });
            callbacks.onComplete();
          });
          return { unsubscribe: () => undefined };
        },
      },
    };
    await fn({ tmp, workloadsDir, binary, client, stops, starts, hostStops, hostStarts });
  } finally {
    if (prevRuntimeDir === undefined) {
      Reflect.deleteProperty(process.env, "LOCAL_AI_RUNTIME_DIR");
    } else {
      process.env["LOCAL_AI_RUNTIME_DIR"] = prevRuntimeDir;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

function reconcileB(workloadsDir: string, client: WorkloadClient): Promise<ReconcileResult> {
  return reconcileOnce({
    workloadsDir,
    getClient: () => client,
    filter: (m) => m.metadata.name === "b",
  });
}

// The ModelHost passes filter every ModelRun out (the replacement's name is
// not a ModelRun name) so only the host reconciles.
function reconcileHostB(workloadsDir: string, client: WorkloadClient): Promise<ReconcileResult> {
  return reconcileOnce({
    workloadsDir,
    getClient: () => client,
    filter: (m) => m.metadata.name === "host-b",
  });
}

function reportOf(result: ReconcileResult, name: string): ReconcileNodeReport | undefined {
  return result.reports.find((r) => r.name === name);
}

// Read through a structural cast so the file type-checks on the base, where
// the report type has no residencyPolicyReason field. Never widen any type.
function residencyPolicyReason(report: object | undefined): unknown {
  return (report as { residencyPolicyReason?: unknown }).residencyPolicyReason;
}

function reconcileErrorReason(
  conditions: readonly ModelHostCondition[] | undefined,
): string | undefined {
  const condition = conditions?.find((c) => c.type === "ReconcileError" && c.status === "True");
  return condition?.reason;
}

function localHostReconcileError(name: string): readonly ModelHostCondition[] | undefined {
  const status = readModelHostRuntimeStatus({ name }, resolveEnv(process.env));
  return status?.conditions;
}

describe("#519 reconcile residency policy reasons", () => {
  const RESIDENCY_ENV_KEYS = [
    "LLAMACTL_NODE_NAME",
    "LLAMACTL_RESIDENCY_STORE",
    "LOCAL_AI_RUNTIME_DIR",
    "DEV_STORAGE",
    "LLAMACTL_WORKLOADS_DIR",
  ] as const;
  let savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedEnv = {};
    for (const key of RESIDENCY_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      Reflect.deleteProperty(process.env, key);
    }
  });

  afterEach(() => {
    for (const key of RESIDENCY_ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
  });

  // Mutation pinned: the reconciler's ModelRun report drops the evict
  // refusal's typed reason, so a min-residency refusal is only visible as
  // free text on the base.
  test("R1: a ModelRun evict inside minResidencySeconds reports EvictMinResidency", async () => {
    await inReconcileCase(async ({ tmp, workloadsDir, client, stops, starts }) => {
      const storePath = join(tmp, "rs", "operations.sqlite");
      process.env["LLAMACTL_NODE_NAME"] = "local";
      process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
      seedReadyLifecycle(storePath, "a", Date.now());
      saveNodeRunPolicy(workloadsDir, "local", {
        node: "local",
        memoryGiB: 64,
        minResidencySeconds: 3600,
      });
      const result = await reconcileB(workloadsDir, client);
      expect(stops).toEqual([]);
      expect(starts).toEqual([]);
      const report = reportOf(result, "b");
      expect(residencyPolicyReason(report)).toBe("EvictMinResidency");
      expect(report?.error ?? "").toContain("minResidencySeconds of 3600");
    });
  });

  // Mutation pinned: the switch-cooldown refusal reason never reaches the
  // ModelRun report either.
  test("R2: a ModelRun evict inside the switch cooldown reports EvictCooldown", async () => {
    await inReconcileCase(async ({ tmp, workloadsDir, client, stops, starts }) => {
      const storePath = join(tmp, "rs", "operations.sqlite");
      process.env["LLAMACTL_NODE_NAME"] = "local";
      process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
      seedSwitch(storePath, Date.now() - 10_000);
      saveNodeRunPolicy(workloadsDir, "local", {
        node: "local",
        memoryGiB: 64,
        switchCooldownSeconds: 3600,
      });
      const result = await reconcileB(workloadsDir, client);
      expect(stops).toEqual([]);
      expect(starts).toEqual([]);
      const report = reportOf(result, "b");
      expect(residencyPolicyReason(report)).toBe("EvictCooldown");
      expect(report?.error ?? "").toContain("switchCooldownSeconds of 3600");
    });
  });

  // Mutation pinned: an unverifiable readiness read must fail closed with a
  // typed reason, not a bare error string.
  test("R3: an unverifiable anonymous min-residency read reports EvictMinResidencyUnknown", async () => {
    await inReconcileCase(async ({ workloadsDir, client, stops, starts }) => {
      saveNodeRunPolicy(workloadsDir, "local", {
        node: "local",
        memoryGiB: 64,
        minResidencySeconds: 3600,
      });
      const { client: remote, calls } = withRemoteStatus(client, () =>
        Promise.reject(new Error("residency store offline")),
      );
      const result = await reconcileB(workloadsDir, remote);
      expect(stops).toEqual([]);
      expect(starts).toEqual([]);
      expect(calls.count).toBeGreaterThanOrEqual(1);
      const report = reportOf(result, "b");
      expect(residencyPolicyReason(report)).toBe("EvictMinResidencyUnknown");
      expect(report?.error ?? "").toContain("its residency readiness could not be verified (");
    });
  });

  // Mutation pinned: a refused local ModelHost replacement records its
  // ReconcileError as ApplyFailed instead of the residency-policy reason.
  test("R4: a local ModelHost replacement refuses EvictMinResidency with the typed condition", async () => {
    await inHostReconcileCase(
      async ({ tmp, workloadsDir, binary, client, stops, starts, hostStops, hostStarts }) => {
        const storePath = join(tmp, "rs", "operations.sqlite");
        process.env["LLAMACTL_NODE_NAME"] = "local";
        process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
        seedReadyLifecycle(storePath, "a", Date.now());
        saveNodeRunPolicy(workloadsDir, "local", {
          node: "local",
          memoryGiB: 64,
          minResidencySeconds: 3600,
        });
        saveModelHost(mkModelHostManifest("host-b", "a", binary), workloadsDir);
        const result = await reconcileHostB(workloadsDir, client);
        const report = reportOf(result, "host-b");
        expect(residencyPolicyReason(report)).toBe("EvictMinResidency");
        expect(report?.error ?? "").toContain("minResidencySeconds of 3600");
        expect(reconcileErrorReason(localHostReconcileError("host-b"))).toBe("EvictMinResidency");
        const message = localHostReconcileError("host-b")?.find(
          (c) => c.type === "ReconcileError",
        )?.message;
        expect(message ?? "").toContain("minResidencySeconds of 3600");
        expect(stops).toEqual([]);
        expect(starts).toEqual([]);
        expect(hostStops).toEqual([]);
        expect(hostStarts).toEqual([]);
      },
    );
  });

  // Mutation pinned: the same drop on the switch-cooldown refusal.
  test("R5: a local ModelHost replacement refuses EvictCooldown with the typed condition", async () => {
    await inHostReconcileCase(
      async ({ tmp, workloadsDir, binary, client, stops, starts, hostStops, hostStarts }) => {
        const storePath = join(tmp, "rs", "operations.sqlite");
        process.env["LLAMACTL_NODE_NAME"] = "local";
        process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
        seedSwitch(storePath, Date.now() - 10_000);
        saveNodeRunPolicy(workloadsDir, "local", {
          node: "local",
          memoryGiB: 64,
          switchCooldownSeconds: 3600,
        });
        saveModelHost(mkModelHostManifest("host-b", "a", binary), workloadsDir);
        const result = await reconcileHostB(workloadsDir, client);
        const report = reportOf(result, "host-b");
        expect(residencyPolicyReason(report)).toBe("EvictCooldown");
        expect(report?.error ?? "").toContain("switchCooldownSeconds of 3600");
        expect(reconcileErrorReason(localHostReconcileError("host-b"))).toBe("EvictCooldown");
        expect(stops).toEqual([]);
        expect(starts).toEqual([]);
        expect(hostStops).toEqual([]);
        expect(hostStarts).toEqual([]);
      },
    );
  });

  // Mutation pinned: the remote ModelHost fail-closed arm records the
  // controller-history ReconcileError as ApplyFailed too.
  test("R6: a remote ModelHost replacement fails closed EvictMinResidencyUnknown in the controller history", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-policy-reason-remote-"));
    const prevRuntimeDir = process.env["LOCAL_AI_RUNTIME_DIR"];
    const prevDevStorage = process.env["DEV_STORAGE"];
    process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
    process.env["DEV_STORAGE"] = join(tmp, "dev-storage");
    try {
      const workloadsDir = join(tmp, "workloads");
      saveWorkload(mkManifest("a", { node: "gpu1" }), workloadsDir);
      const binary = join(tmp, "omlx");
      writeFileSync(binary, "#!/bin/sh\nexit 0\n");
      saveModelHost(mkModelHostManifest("host-b", "a", binary, { node: "gpu1" }), workloadsDir);
      saveNodeRunPolicy(workloadsDir, "gpu1", {
        node: "gpu1",
        memoryGiB: 64,
        minResidencySeconds: 3600,
      });
      const state: WorkloadStateMap = new Map([["a", { up: true, rel: "a.gguf", args: [] }]]);
      const stops: string[] = [];
      const hostStops: string[] = [];
      const hostStarts: string[] = [];
      const base = makeClient(state);
      const client: WorkloadClient = {
        ...base,
        serverStop: {
          mutate: (input): Promise<unknown> => {
            stops.push(input.workload);
            return base.serverStop.mutate(input);
          },
        },
        modelHostStop: {
          mutate: (input): Promise<unknown> => {
            hostStops.push(input.workload);
            return base.modelHostStop.mutate(input);
          },
        },
        modelHostStart: {
          subscribe: (input, callbacks): { unsubscribe: () => undefined } => {
            hostStarts.push(input.workload);
            queueMicrotask(() => {
              callbacks.onData({
                type: "done",
                result: { ok: true, pid: 12345, state: "Running" },
              });
              callbacks.onComplete();
            });
            return { unsubscribe: () => undefined };
          },
        },
        residencyStatus: {
          query: (): Promise<never> => Promise.reject(new Error("boom")),
        },
      };
      const result = await reconcileOnce({
        workloadsDir,
        getClient: () => client,
        filter: (m) => m.metadata.name === "host-b",
      });
      const report = reportOf(result, "host-b");
      expect(residencyPolicyReason(report)).toBe("EvictMinResidencyUnknown");
      expect(report?.error ?? "").toContain("its residency readiness could not be verified (");
      const history = readControllerHostHistory(workloadsDir, "gpu1", "host-b");
      expect(history).not.toBeNull();
      expect(reconcileErrorReason(history?.conditions)).toBe("EvictMinResidencyUnknown");
      expect(stops).toEqual([]);
      expect(hostStops).toEqual([]);
      expect(hostStarts).toEqual([]);
    } finally {
      if (prevRuntimeDir === undefined) {
        Reflect.deleteProperty(process.env, "LOCAL_AI_RUNTIME_DIR");
      } else {
        process.env["LOCAL_AI_RUNTIME_DIR"] = prevRuntimeDir;
      }
      if (prevDevStorage === undefined) {
        Reflect.deleteProperty(process.env, "DEV_STORAGE");
      } else {
        process.env["DEV_STORAGE"] = prevDevStorage;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Mutation pinned: dropping the EvictCooldownUnknown arm from either the
  // ModelRun reason set or the refusal-text parser leaves an unreadable
  // switch store visible only as free text.
  test("R7: an unreadable switch store fails a ModelRun evict closed with EvictCooldownUnknown", async () => {
    await inReconcileCase(async ({ tmp, workloadsDir, client, stops, starts }) => {
      const storePath = join(tmp, "unreadable-ops.sqlite");
      process.env["LLAMACTL_NODE_NAME"] = "local";
      process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
      writeFileSync(storePath, "not sqlite");
      expect("error" in readResidencyStoreSnapshot(storePath)).toBe(true);
      saveNodeRunPolicy(workloadsDir, "local", {
        node: "local",
        memoryGiB: 64,
        switchCooldownSeconds: 3600,
      });
      const result = await reconcileB(workloadsDir, client);
      expect(stops).toEqual([]);
      expect(starts).toEqual([]);
      const report = reportOf(result, "b");
      expect(residencyPolicyReason(report)).toBe("EvictCooldownUnknown");
      expect(report?.error ?? "").toContain(
        "its node's last profile switch could not be verified (",
      );
    });
  });

  // Mutation pinned: the same unreadable store under a local ModelHost
  // replacement records EvictCooldownUnknown on the report and as the
  // ReconcileError reason, not ApplyFailed.
  test("R8: an unreadable switch store fails a local ModelHost replacement closed with EvictCooldownUnknown", async () => {
    await inHostReconcileCase(
      async ({ tmp, workloadsDir, binary, client, stops, starts, hostStops, hostStarts }) => {
        const storePath = join(tmp, "unreadable-ops.sqlite");
        process.env["LLAMACTL_NODE_NAME"] = "local";
        process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
        writeFileSync(storePath, "not sqlite");
        expect("error" in readResidencyStoreSnapshot(storePath)).toBe(true);
        saveNodeRunPolicy(workloadsDir, "local", {
          node: "local",
          memoryGiB: 64,
          switchCooldownSeconds: 3600,
        });
        saveModelHost(mkModelHostManifest("host-b", "a", binary), workloadsDir);
        const result = await reconcileHostB(workloadsDir, client);
        const report = reportOf(result, "host-b");
        expect(residencyPolicyReason(report)).toBe("EvictCooldownUnknown");
        expect(report?.error ?? "").toContain(
          "its node's last profile switch could not be verified (",
        );
        expect(reconcileErrorReason(localHostReconcileError("host-b"))).toBe(
          "EvictCooldownUnknown",
        );
        expect(stops).toEqual([]);
        expect(starts).toEqual([]);
        expect(hostStops).toEqual([]);
        expect(hostStarts).toEqual([]);
      },
    );
  });

  // Guard: a refusal outside the residency policy must never carry the new
  // field — EvictNodeUnverified stays a plain refusal. Passes at base and fix.
  test("G1: a ModelRun EvictNodeUnverified refusal carries no residencyPolicyReason", async () => {
    await inReconcileCase(async ({ workloadsDir, client, stops, starts }) => {
      const result = await reconcileB(workloadsDir, client);
      const report = reportOf(result, "b");
      expect(report?.error ?? "").toContain("refusing to evict 'a'");
      expect("residencyPolicyReason" in (report ?? {})).toBe(false);
      expect(residencyPolicyReason(report)).toBeUndefined();
      expect(stops).toEqual([]);
      expect(starts).toEqual([]);
    }, "other");
  });

  // Guard: two manifests claiming the victim name refuse EvictAmbiguousIdentity,
  // which is outside the residency policy: no report key, and the local
  // ModelHost ReconcileError reason stays ApplyFailed. Passes at base and fix.
  test("G1: a ModelHost EvictAmbiguousIdentity refusal stays ApplyFailed", async () => {
    await inHostReconcileCase(
      async ({ workloadsDir, binary, client, stops, hostStops, hostStarts }) => {
        // A second stored manifest claiming the victim's name under a
        // different file makes the freed capacity unattributable.
        writeFileSync(join(workloadsDir, "duplicate-claim.yaml"), stringifyYaml(mkManifest("a")));
        saveModelHost(mkModelHostManifest("host-b", "a", binary), workloadsDir);
        const result = await reconcileHostB(workloadsDir, client);
        const report = reportOf(result, "host-b");
        expect(report?.error ?? "").toContain("refusing to evict 'a'");
        expect("residencyPolicyReason" in (report ?? {})).toBe(false);
        expect(reconcileErrorReason(localHostReconcileError("host-b"))).toBe("ApplyFailed");
        expect(stops).toEqual([]);
        expect(hostStops).toEqual([]);
        expect(hostStarts).toEqual([]);
      },
    );
  });

  // Guard: with both gates disabled the evict proceeds exactly as before and
  // no report carries the new key. Passes at base and fix.
  test("G2: minResidencySeconds 0 evicts the ModelRun and reports no residencyPolicyReason", async () => {
    await inReconcileCase(async ({ workloadsDir, client, stops, starts }) => {
      saveNodeRunPolicy(workloadsDir, "local", {
        node: "local",
        memoryGiB: 64,
        minResidencySeconds: 0,
      });
      const result = await reconcileB(workloadsDir, client);
      expect(stops).toContain("a");
      expect(starts).toContain("b");
      for (const report of result.reports) {
        expect("residencyPolicyReason" in report).toBe(false);
      }
    });
  });

  // Guard: the same disabled gates under a ModelHost replacement: the
  // evict completes and no report carries the key. Passes at base and fix.
  test("G2: minResidencySeconds 0 evicts under a ModelHost replacement with no residencyPolicyReason", async () => {
    await inHostReconcileCase(
      async ({ workloadsDir, binary, client, stops, hostStops, hostStarts }) => {
        saveNodeRunPolicy(workloadsDir, "local", {
          node: "local",
          memoryGiB: 64,
          minResidencySeconds: 0,
        });
        saveModelHost(
          mkModelHostManifest("host-b", "a", binary, { expectedMemoryGiB: 8 }),
          workloadsDir,
        );
        const result = await reconcileHostB(workloadsDir, client);
        expect(stops).toContain("a");
        expect(hostStops).toEqual([]);
        expect(hostStarts).toContain("host-b");
        for (const report of result.reports) {
          expect("residencyPolicyReason" in report).toBe(false);
        }
      },
    );
  });

  // Guard: the M7 admission path is untouched by the residency-policy
  // mapping: BudgetExceeded keeps its typed admission reason and its
  // ReconcileError reason, and gains no residencyPolicyReason key.
  // Passes at base and fix.
  test("G3: a local ModelHost BudgetExceeded refusal keeps its admission reason", async () => {
    await inHostReconcileCase(async ({ workloadsDir, binary, client, hostStarts }) => {
      saveWorkload(mkManifest("resident-run", { ram: 24 }), workloadsDir);
      saveNodeRunPolicy(workloadsDir, "local", { node: "local", memoryGiB: 24 });
      saveModelHost(
        mkModelHostManifest("host-b", undefined, binary, { expectedMemoryGiB: 8 }),
        workloadsDir,
      );
      const result = await reconcileHostB(workloadsDir, client);
      const report = reportOf(result, "host-b");
      expect(report?.error ?? "").toContain("Budget is 24.0 GiB");
      expect("residencyPolicyReason" in (report ?? {})).toBe(false);
      expect(reconcileErrorReason(localHostReconcileError("host-b"))).toBe("BudgetExceeded");
      expect(hostStarts).toEqual([]);
    });
  });

  // Wording pin: the reconciler's policy-reason parser depends on these
  // apply.ts refusal literals. Passes at base and fix; fails if the fix
  // rewords the messages out from under the parser.
  test("G4: apply.ts keeps the refusal wording the policy-reason parser depends on", () => {
    const applySrc = readFileSync(join(import.meta.dir, "../../src/workload/apply.ts"), "utf8");
    expect(applySrc).toContain(
      "refusing to evict '${refusal.target}': ${refusal.why}; no eviction, stop, or start was attempted",
    );
    expect(applySrc).toContain("under the node's minResidencySeconds of ");
    expect(applySrc).toContain("its residency readiness could not be verified (");
    expect(applySrc).toContain("its node's last profile switch could not be verified (");
    const switchWasIdx = applySrc.indexOf("the node's last profile switch was ");
    const cooldownIdx = applySrc.indexOf("switchCooldownSeconds of ");
    expect(switchWasIdx).toBeGreaterThan(-1);
    expect(cooldownIdx).toBeGreaterThan(switchWasIdx);
  });
});
