// Part of #519: the router's applyAgentWorkload throws a TRPCError carrying
// the workload.apply refusal text verbatim (for ModelRun and ModelHost
// alike), so a residency-policy eviction refusal reaches Ops Chat as a
// thrown INTERNAL_SERVER_ERROR instead of a returned status payload. The
// dispatcher must map the four residency-policy whys back to the
// `apply_refused` envelope without touching stop-fence refusals, other
// tools, non-residency failures or non-Error throws. At the pinned base
// every thrown refusal reports `INTERNAL_SERVER_ERROR`, so R1-R6 fail by
// assertion while the guards (G1-G6) already pass.
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { setSessionRefcountRegistry } from "@llamactl/core/residency/sessions";
import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelRun } from "../src/workload/schema.js";

import { readOpsChatAudit } from "../src/ops-chat/audit.js";
import { auditOpsChatToolRun, type Caller, dispatchOpsChatTool } from "../src/ops-chat/dispatch.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { applyOne, type WorkloadClient } from "../src/workload/apply.js";
import { saveWorkload } from "../src/workload/store.js";

let runtimeDir = "";
let auditPath = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-opschat-thrown-residency-"));
  auditPath = join(runtimeDir, "audit.jsonl");
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    LLAMACTL_OPS_CHAT_AUDIT: auditPath,
    DEV_STORAGE: runtimeDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMACTL_CONFIG: join(runtimeDir, "config"),
    LLAMACTL_WORKLOADS_DIR: join(runtimeDir, "workloads"),
  });
});

afterEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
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

// The router's applyAgentWorkload never returns a refusal: it throws
// `new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: result.error })`
// for ModelRun and ModelHost alike, so the stub rejects instead of replying.
function makeThrowingCaller(handlers: Record<string, Error>, calls: RecordedCall[]): Caller {
  const stubs: Record<string, (input: unknown) => Promise<never>> = {};
  for (const [method, error] of Object.entries(handlers)) {
    stubs[method] = async (input: unknown): Promise<never> => {
      await Promise.resolve();
      calls.push({ method, input });
      throw error;
    };
  }
  return { ...stubs } as unknown as Caller;
}

// The residency-policy refusal texts evictRefusalMessage writes
// (packages/remote/src/workload/apply.ts) for each of the four whys.
const minResidencyThrown =
  "refusing to evict 'v': it has been ready for 12s, under the node's " +
  "minResidencySeconds of 600; retry in 588s; no eviction, stop, or " +
  "start was attempted";

const cooldownThrown =
  "refusing to evict 'v': the node's last profile switch was 12s ago, under " +
  "the node's switchCooldownSeconds of 300; retry in 288s; no eviction, " +
  "stop, or start was attempted";

// The why itself carries '; ', so the refusal text holds two clauses before
// the fixed suffix: only a greedy why match separates them.
const minResidencyUnknownThrown =
  "refusing to evict 'v': its residency readiness could not be verified " +
  "(residencyStatus timed out after 10000ms; peer gone); no eviction, " +
  "stop, or start was attempted";

const cooldownUnknownThrown =
  "refusing to evict 'v': its node's last profile switch could not be " +
  "verified (victim node switch gates unavailable (StoreUnreadable)); no " +
  "eviction, stop, or start was attempted";

function applyPayload(conditions: Record<string, unknown>[]): Record<string, unknown> {
  return {
    action: "pending",
    path: join(runtimeDir, "workloads", "w1.yaml"),
    status: {
      phase: "Failed",
      serverPid: null,
      endpoint: null,
      lastTransitionTime: "2026-01-02T03:04:05.000Z",
      conditions,
    },
    name: "w1",
    node: "n1",
  };
}

function dispatchWetApply(caller: Caller): ReturnType<typeof dispatchOpsChatTool> {
  return dispatchOpsChatTool(caller, {
    name: "llamactl.workload.apply",
    arguments: { yaml: "x: 1" },
    dryRun: false,
  });
}

describe("#519 ops-chat workload.apply thrown residency policy refusal", () => {
  // Kills: reporting a thrown EvictMinResidency apply refusal as a plain
  // INTERNAL_SERVER_ERROR dispatch failure.
  test("R1 a thrown EvictMinResidency refusal maps to apply_refused", async () => {
    const calls: RecordedCall[] = [];
    const caller = makeThrowingCaller(
      {
        workloadApply: new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: minResidencyThrown,
        }),
      },
      calls,
    );

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({
      code: "apply_refused",
      message: `workloadApply refused by the residency policy (EvictMinResidency): ${minResidencyThrown}`,
    });
    expect("result" in res).toBe(false);
    expect(calls).toEqual([{ method: "workloadApply", input: { yaml: "x: 1" } }]);
  });

  // Kills: recognizing only some of the four residency-policy whys.
  test("R2 a thrown EvictCooldown refusal maps to apply_refused", async () => {
    const calls: RecordedCall[] = [];
    const caller = makeThrowingCaller(
      {
        workloadApply: new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: cooldownThrown }),
      },
      calls,
    );

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({
      code: "apply_refused",
      message: `workloadApply refused by the residency policy (EvictCooldown): ${cooldownThrown}`,
    });
    expect("result" in res).toBe(false);
  });

  // Kills: a non-greedy why match, which stops the why at the '; ' inside
  // the unreadable-store detail and loses the fixed suffix boundary.
  test("R3 a thrown EvictMinResidencyUnknown why containing '; ' maps to apply_refused", async () => {
    const calls: RecordedCall[] = [];
    const caller = makeThrowingCaller(
      {
        workloadApply: new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: minResidencyUnknownThrown,
        }),
      },
      calls,
    );

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({
      code: "apply_refused",
      message: `workloadApply refused by the residency policy (EvictMinResidencyUnknown): ${minResidencyUnknownThrown}`,
    });
    expect("result" in res).toBe(false);
  });

  test("R4 a thrown EvictCooldownUnknown refusal maps to apply_refused", async () => {
    const calls: RecordedCall[] = [];
    const caller = makeThrowingCaller(
      {
        workloadApply: new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: cooldownUnknownThrown,
        }),
      },
      calls,
    );

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({
      code: "apply_refused",
      message: `workloadApply refused by the residency policy (EvictCooldownUnknown): ${cooldownUnknownThrown}`,
    });
    expect("result" in res).toBe(false);
  });

  // Drift guard: the mapping runs against the real applyOne refusal text,
  // not a hand-written string, so a change to evictRefusalMessage's
  // wording fails here rather than silently unmapping every refusal.
  test("R5 the real applyOne refusal text maps through the thrown envelope", async () => {
    const workloadsDir = join(runtimeDir, "workloads");
    saveWorkload(mkManifest("victim"), workloadsDir);
    const state: WorkloadStateMap = new Map([
      ["victim", { up: true, rel: "victim.gguf", args: [] }],
    ]);
    const result = await applyOne(
      mkManifest("b", { annotations: { "llamactl.io/evict": "victim" }, port: 8090 }),
      () => makeClient(state),
      undefined,
      undefined,
      {
        workloadsDir,
        getNodeBudgetGiB: () => 32,
        getNodeResidency: () => ({ minResidencySeconds: 600 }),
        evictReadySinceMs: () => Date.now() - 5000,
      },
    );
    if (typeof result.error !== "string") {
      throw new Error(`expected a residency refusal, got: ${JSON.stringify(result)}`);
    }
    const thrown = result.error;
    expect(thrown).toContain("refusing to evict 'victim'");
    expect(thrown).toContain("minResidencySeconds of 600");

    const calls: RecordedCall[] = [];
    const caller = makeThrowingCaller(
      { workloadApply: new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: thrown }) },
      calls,
    );

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({
      code: "apply_refused",
      message: `workloadApply refused by the residency policy (EvictMinResidency): ${thrown}`,
    });
  });

  // Kills: operatorRunTool auditing a thrown residency refusal under its
  // raw INTERNAL_SERVER_ERROR code.
  test("R6 the router audit records apply_refused for a thrown residency refusal", async () => {
    const calls: RecordedCall[] = [];
    const caller = makeThrowingCaller(
      {
        workloadApply: new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: minResidencyThrown,
        }),
      },
      calls,
    );

    const res = await dispatchWetApply(caller);

    // The same fields router.ts's operatorRunTool feeds to the audit.
    auditOpsChatToolRun({
      tool: "llamactl.workload.apply",
      arguments: { yaml: "x: 1" },
      dryRun: false,
      ok: res.ok,
      durationMs: res.durationMs,
      ...(res.ok
        ? {}
        : {
            errorCode: res.error?.code ?? "dispatch_error",
            errorMessage: res.error?.message ?? "(no message)",
          }),
    });

    const audit = readOpsChatAudit({ path: auditPath });
    expect(audit.entries).toHaveLength(1);
    expect(audit.entries[0]?.ok).toBe(false);
    expect(audit.entries[0]?.errorCode).toBe("apply_refused");
  });

  // Guard: an ordinary eviction refusal (session fence) keeps its raw
  // INTERNAL_SERVER_ERROR code and message.
  test("G1 a thrown stop-fence refusal stays INTERNAL_SERVER_ERROR", async () => {
    const thrown =
      "refusing to evict 'v': sessions s1 are still active; no eviction, " +
      "stop, or start was attempted";
    const calls: RecordedCall[] = [];
    const caller = makeThrowingCaller(
      { workloadApply: new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: thrown }) },
      calls,
    );

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({ code: "INTERNAL_SERVER_ERROR", message: thrown });
  });

  // Guards against over-broad matching: a refusal text that does not start
  // with the fixed prefix, or whose why carries an extra clause, stays
  // unmapped.
  test.each([
    [
      "prefixed",
      "apply failed: refusing to evict 'v': it has been ready for 1s, under " +
        "the node's minResidencySeconds of 600; retry in 599s; no eviction, " +
        "stop, or start was attempted",
    ],
    [
      "extra clause in the why",
      "refusing to evict 'v': it has been ready for 1s, under the node's " +
        "minResidencySeconds of 600; retry in 599s; but a forced eviction " +
        "may still apply; no eviction, stop, or start was attempted",
    ],
  ] as const)("G2 a %s residency-shaped refusal stays unmapped", async (_label, thrown) => {
    const calls: RecordedCall[] = [];
    const caller = makeThrowingCaller(
      { workloadApply: new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: thrown }) },
      calls,
    );

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({ code: "INTERNAL_SERVER_ERROR", message: thrown });
  });

  // Guard: a non-Error throw is not a tRPC error envelope and stays a
  // dispatch_error.
  test("G3 a non-Error throw stays dispatch_error", async () => {
    const thrown =
      "refusing to evict 'v': it has been ready for 1s, under the node's " +
      "minResidencySeconds of 600; retry in 599s; no eviction, stop, or " +
      "start was attempted";
    const calls: RecordedCall[] = [];
    const caller = {
      workloadApply: async (input: unknown): Promise<never> => {
        await Promise.resolve();
        calls.push({ method: "workloadApply", input });
        // Deliberately not an Error: pins the dispatch_error branch for a
        // caller that rejects with a raw string.
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw thrown;
      },
    } as unknown as Caller;

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({ code: "dispatch_error", message: thrown });
  });

  // Guard: the mapping is scoped to workload.apply — the same thrown text
  // on a different tool stays a plain dispatch failure.
  test("G4 server.stop with the same thrown text is not mapped", async () => {
    const calls: RecordedCall[] = [];
    const caller = makeThrowingCaller(
      { serverStop: new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: minResidencyThrown }) },
      calls,
    );

    const res = await dispatchOpsChatTool(caller, {
      name: "llamactl.server.stop",
      arguments: { workload: "w1" },
      dryRun: false,
    });

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({ code: "INTERNAL_SERVER_ERROR", message: minResidencyThrown });
    expect(calls).toEqual([{ method: "serverStop", input: { workload: "w1" } }]);
  });

  // Guard: a plain Error without a code stays a dispatch_error.
  test("G5 a plain Error without a code stays dispatch_error", async () => {
    const calls: RecordedCall[] = [];
    const caller = makeThrowingCaller({ workloadApply: new Error("boom") }, calls);

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({ code: "dispatch_error", message: "boom" });
  });

  // Guard: the returned-status mapping from #1470 still works alongside
  // the thrown one — a resolved EvictCooldown payload maps with the
  // procedure payload kept in `result`.
  test("G6 the returned-status EvictCooldown mapping still works", async () => {
    const payload = applyPayload([
      {
        type: "Applied",
        status: "False",
        reason: "EvictCooldown",
        message: cooldownThrown,
        lastTransitionTime: "2026-01-02T03:04:05.000Z",
      },
    ]);
    const calls: RecordedCall[] = [];
    const caller = makeFakeCaller({ workloadApply: payload }, calls);

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({
      code: "apply_refused",
      message: `workloadApply refused by the residency policy (EvictCooldown): ${cooldownThrown}`,
    });
    expect(res.result).toEqual(payload);
  });
});

type WorkloadState = { up: boolean; rel: string; args: string[] };
type WorkloadStateMap = Map<string, WorkloadState>;

// The fake WorkloadClient from packages/remote/test/workload/
// apply-evict-min-residency.test.ts: a fully up 'victim' that no gate in
// this test is allowed to stop or restart.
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

function mkManifest(
  name: string,
  overrides: Partial<{ annotations: Record<string, string>; port: number }> = {},
): ModelRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: { name, labels: {}, annotations: overrides.annotations ?? {} },
    spec: {
      node: "local",
      enabled: true,
      target: { kind: "rel", value: `${name}.gguf` },
      extraArgs: [],
      workers: [],
      restartPolicy: "Always",
      gateway: false,
      allowExternalBind: false,
      timeoutSeconds: 60,
      endpoint: { host: "127.0.0.1", port: overrides.port ?? 8181 },
      resources: { expectedMemoryGiB: 8 },
    },
  };
}
