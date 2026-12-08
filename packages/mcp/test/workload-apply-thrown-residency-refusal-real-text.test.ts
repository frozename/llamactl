// Part of #519: drift guard between the refusal wording applyOne writes
// (packages/remote/src/workload/apply.ts's evictRefusalMessage) and the two
// thrown-error mappers that parse it — MCP's
// workloadApplyThrownResidencyRefusal (packages/mcp/src/tools/mutations.ts)
// and Ops Chat's opsChatThrownResidencyPolicyRefusal
// (packages/remote/src/ops-chat/dispatch.ts). Each case runs a real wet
// applyOne eviction refusal and maps its verbatim result.error through both
// mappers, so a wording change fails here instead of silently unmapping every
// thrown refusal on both surfaces.
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { setSessionRefcountRegistry } from "@llamactl/core/residency/sessions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelRun } from "../../remote/src/workload/schema.js";

import { opsChatThrownResidencyPolicyRefusal } from "../../remote/src/ops-chat/dispatch.js";
import { applyOne, type WorkloadClient } from "../../remote/src/workload/apply.js";
import { saveWorkload } from "../../remote/src/workload/store.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { workloadApplyThrownResidencyRefusal } from "../src/tools/mutations.js";

let runtimeDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-thrown-residency-real-"));
  // Snapshot first, then override: LLAMACTL_NODE_NAME must stay unset so the
  // evict gates take the cross-node residencyStatus read the fake serves.
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMACTL_CONFIG: join(runtimeDir, "config"),
    LLAMACTL_WORKLOADS_DIR: join(runtimeDir, "workloads"),
  });
  delete process.env["LLAMACTL_NODE_NAME"];
});

afterEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
});

type WorkloadState = { up: boolean; rel: string; args: string[] };
type WorkloadStateMap = Map<string, WorkloadState>;
type ApplyRunResult = Awaited<ReturnType<typeof applyOne>>;
type ApplyOneOpts = NonNullable<Parameters<typeof applyOne>[4]>;

// The fake WorkloadClient from packages/remote/test/ops-chat-workload-
// thrown-residency-refusal.test.ts: a fully up 'victim' that no gate in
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

// Adds a residencyStatus.query to a WorkloadClient fake. The payload is
// unknown so the gates' fail-closed branches can be exercised without
// modeling the full read-out shape (same pattern as
// packages/remote/test/workload/apply-evict-switch-cooldown.test.ts).
function withResidencyStatus(
  client: WorkloadClient,
  respond: (input: { node: string }) => Promise<unknown>,
): WorkloadClient {
  const wrapped = {
    ...client,
    residencyStatus: {
      query: (input: { node: string }): Promise<unknown> => respond(input),
    },
  };
  return wrapped as unknown as WorkloadClient;
}

function mkManifest(
  name: string,
  overrides: Partial<{ annotations: Record<string, string>; port: number; node: string }> = {},
): ModelRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: { name, labels: {}, annotations: overrides.annotations ?? {} },
    spec: {
      node: overrides.node ?? "gpu1",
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

function firstFalseReason(result: ApplyRunResult): string {
  for (const condition of result.statusSection.conditions) {
    if (condition.status === "False" && condition.reason !== undefined) {
      return condition.reason;
    }
  }
  throw new Error(`no False status condition in ${JSON.stringify(result.statusSection)}`);
}

type RefusalCase = {
  victimNode?: string;
  residency?: { minResidencySeconds?: number; switchCooldownSeconds?: number };
  evictReadySinceMs?: (workload: string) => number | undefined;
  evictReadinessTimeoutMs?: number;
  residencyRespond?: (input: { node: string }) => Promise<unknown>;
};

// Runs one wet applyOne eviction refusal against a saved victim and returns
// the refusal's condition reason plus its verbatim result.error text.
async function runEvictRefusal(c: RefusalCase): Promise<{ reason: string; text: string }> {
  const workloadsDir = join(runtimeDir, "workloads");
  saveWorkload(mkManifest("victim", { node: c.victimNode ?? "gpu1" }), workloadsDir);
  const state: WorkloadStateMap = new Map([["victim", { up: true, rel: "victim.gguf", args: [] }]]);
  const base = makeClient(state);
  const client =
    c.residencyRespond === undefined ? base : withResidencyStatus(base, c.residencyRespond);
  const opts: ApplyOneOpts = {
    workloadsDir,
    getNodeBudgetGiB: () => 32,
    getNodeResidency: () => c.residency ?? null,
    ...(c.evictReadySinceMs !== undefined ? { evictReadySinceMs: c.evictReadySinceMs } : {}),
    ...(c.evictReadinessTimeoutMs !== undefined
      ? { evictReadinessTimeoutMs: c.evictReadinessTimeoutMs }
      : {}),
  };
  const result = await applyOne(
    mkManifest("b", { annotations: { "llamactl.io/evict": "victim" }, port: 8090 }),
    () => client,
    undefined,
    undefined,
    opts,
  );
  if (typeof result.error !== "string") {
    throw new Error(`expected a residency refusal, got: ${JSON.stringify(result)}`);
  }
  return { reason: firstFalseReason(result), text: result.error };
}

function expectBothMappers(text: string, reason: string): void {
  const expected = `workloadApply refused by the residency policy (${reason}): ${text}`;
  expect(workloadApplyThrownResidencyRefusal(new Error(text))).toEqual({
    reason,
    message: expected,
  });
  expect(opsChatThrownResidencyPolicyRefusal("llamactl.workload.apply", new Error(text))).toEqual({
    code: "apply_refused",
    message: expected,
  });
}

describe("#519 thrown residency-policy refusal mappers against real applyOne text", () => {
  test("R1 a real EvictMinResidency refusal maps on both surfaces", async () => {
    const { reason, text } = await runEvictRefusal({
      residency: { minResidencySeconds: 600 },
      evictReadySinceMs: () => Date.now() - 5000,
    });
    expect(reason).toBe("EvictMinResidency");
    expectBothMappers(text, reason);
  });

  // The why carries its own '; ', so only a greedy why match in both mappers
  // keeps the fixed suffix boundary intact.
  test("R2 a real EvictMinResidencyUnknown why containing '; ' maps on both surfaces", async () => {
    const { reason, text } = await runEvictRefusal({
      residency: { minResidencySeconds: 600 },
      evictReadySinceMs: (): number => {
        throw new Error("store read failed; retry (EIO)");
      },
    });
    expect(reason).toBe("EvictMinResidencyUnknown");
    expectBothMappers(text, reason);
  });

  test("R3 a real EvictCooldown refusal maps on both surfaces", async () => {
    const { reason, text } = await runEvictRefusal({
      residency: { switchCooldownSeconds: 300 },
      residencyRespond: (): Promise<unknown> =>
        Promise.resolve({
          switchGates: { status: "available", lastSwitchAtMs: Date.now() - 30_000 },
        }),
    });
    expect(reason).toBe("EvictCooldown");
    expectBothMappers(text, reason);
  });

  test("R4 a real EvictCooldownUnknown refusal maps on both surfaces", async () => {
    const { reason, text } = await runEvictRefusal({
      residency: { switchCooldownSeconds: 300 },
      evictReadinessTimeoutMs: 1000,
      residencyRespond: (): Promise<unknown> => Promise.reject(new Error("peer gone")),
    });
    expect(reason).toBe("EvictCooldownUnknown");
    expectBothMappers(text, reason);
  });

  // Parity: for the R1-R4 real texts, both mappers must yield the identical
  // mapped message, so the two surfaces can never drift apart.
  test("R5 both mappers yield an identical message for every real refusal text", async () => {
    const texts: string[] = [];
    const cases: RefusalCase[] = [
      {
        residency: { minResidencySeconds: 600 },
        evictReadySinceMs: () => Date.now() - 5000,
      },
      {
        residency: { minResidencySeconds: 600 },
        evictReadySinceMs: (): number => {
          throw new Error("store read failed; retry (EIO)");
        },
      },
      {
        residency: { switchCooldownSeconds: 300 },
        residencyRespond: (): Promise<unknown> =>
          Promise.resolve({
            switchGates: { status: "available", lastSwitchAtMs: Date.now() - 30_000 },
          }),
      },
      {
        residency: { switchCooldownSeconds: 300 },
        evictReadinessTimeoutMs: 1000,
        residencyRespond: (): Promise<unknown> => Promise.reject(new Error("peer gone")),
      },
    ];
    for (const c of cases) {
      const { text } = await runEvictRefusal(c);
      texts.push(text);
    }
    expect(texts).toHaveLength(4);
    for (const text of texts) {
      const mcp = workloadApplyThrownResidencyRefusal(new Error(text));
      const ops = opsChatThrownResidencyPolicyRefusal("llamactl.workload.apply", new Error(text));
      expect(mcp).not.toBeNull();
      expect(ops).not.toBeNull();
      expect(mcp?.message).toBe(ops?.message);
    }
  });

  // Guard: a victim on a foreign node is a real EvictNodeUnverified refusal,
  // whose why is not one of the four residency-policy whys, so both mappers
  // must keep it unmapped.
  test("G1 a real EvictNodeUnverified refusal stays unmapped on both surfaces", async () => {
    const { reason, text } = await runEvictRefusal({ victimNode: "other" });
    expect(reason).toBe("EvictNodeUnverified");
    expect(workloadApplyThrownResidencyRefusal(new Error(text))).toBeNull();
    expect(
      opsChatThrownResidencyPolicyRefusal("llamactl.workload.apply", new Error(text)),
    ).toBeNull();
  });

  // Guard: a non-Error throw is not an error envelope on either surface.
  test("G2 a non-Error throw maps to null on both surfaces", () => {
    const thrown =
      "refusing to evict 'victim': it has been ready for 12s, under the node's " +
      "minResidencySeconds of 600; retry in 588s; no eviction, stop, or start was attempted";
    expect(workloadApplyThrownResidencyRefusal(thrown)).toBeNull();
    expect(opsChatThrownResidencyPolicyRefusal("llamactl.workload.apply", thrown)).toBeNull();
  });
});
