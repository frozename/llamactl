import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { setSessionRefcountRegistry } from "@llamactl/core/residency/sessions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Caller, dispatchOpsChatTool, opsChatStopRefusal } from "../src/ops-chat/dispatch.js";
import { mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";

let runtimeDir = "";
let auditPath = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-opschat-residency-"));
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

const transition = "2026-01-02T03:04:05.000Z";

// The refusal message workload.apply writes on an EvictCooldown condition
// (packages/remote/src/workload/apply.ts, checkEvictSwitchCooldown).
const cooldownMessage =
  "refusing to evict 'v': the node's last profile switch was 12s ago, under the " +
  "node's switchCooldownSeconds of 300; retry in 288s; no eviction, stop, or " +
  "start was attempted";

const RESIDENCY_REASONS = [
  "EvictMinResidency",
  "EvictMinResidencyUnknown",
  "EvictCooldown",
  "EvictCooldownUnknown",
] as const;

function applyPayload(args: {
  action: string;
  phase: string;
  serverPid: number | null;
  endpoint: string | null;
  conditions: Record<string, unknown>[];
}): Record<string, unknown> {
  return {
    action: args.action,
    path: join(runtimeDir, "workloads", "w1.yaml"),
    status: {
      phase: args.phase,
      serverPid: args.serverPid,
      endpoint: args.endpoint,
      lastTransitionTime: transition,
      conditions: args.conditions,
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

describe("#519 ops-chat workload.apply residency policy refusal", () => {
  // Kills: reporting an apply whose eviction was refused by the node's
  // residency policy as a successful mutation.
  test("R1 an EvictCooldown refusal maps to apply_refused", async () => {
    const payload = applyPayload({
      action: "pending",
      phase: "Failed",
      serverPid: null,
      endpoint: null,
      conditions: [
        {
          type: "Applied",
          status: "False",
          reason: "EvictCooldown",
          message: cooldownMessage,
          lastTransitionTime: transition,
        },
      ],
    });
    const calls: RecordedCall[] = [];
    const caller = makeFakeCaller({ workloadApply: payload }, calls);

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({
      code: "apply_refused",
      message: `workloadApply refused by the residency policy (EvictCooldown): ${cooldownMessage}`,
    });
    expect(res.result).toEqual(payload);
    expect(calls).toEqual([{ method: "workloadApply", input: { yaml: "x: 1" } }]);
  });

  // Kills: scanning only conditions[0], which is Applied=True/unchanged in
  // the preserved-running eviction shape, and recognizing only some of the
  // four residency-policy reasons.
  test.each([
    [
      "EvictMinResidency",
      "refusing to evict 'v': it has been ready for 12s, under the node's " +
        "minResidencySeconds of 300; retry in 288s; no eviction, stop, or start was attempted",
    ],
    [
      "EvictMinResidencyUnknown",
      "refusing to evict 'v': its residency readiness could not be verified (store unreadable); " +
        "no eviction, stop, or start was attempted",
    ],
    ["EvictCooldown", cooldownMessage],
    [
      "EvictCooldownUnknown",
      "refusing to evict 'v': its node's last profile switch could not be verified (store unreadable); " +
        "no eviction, stop, or start was attempted",
    ],
  ] as const)(
    "R2 the preserved-running shape maps %s later in the list",
    async (reason, message) => {
      const payload = applyPayload({
        action: "unchanged",
        phase: "Running",
        serverPid: 123,
        endpoint: "http://127.0.0.1:8081",
        conditions: [
          { type: "Applied", status: "True", reason: "unchanged", lastTransitionTime: transition },
          {
            type: "EvictRefused",
            status: "False",
            reason,
            message,
            lastTransitionTime: transition,
          },
        ],
      });
      const calls: RecordedCall[] = [];
      const caller = makeFakeCaller({ workloadApply: payload }, calls);

      const res = await dispatchWetApply(caller);

      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe("apply_refused");
      expect(res.error?.message).toContain(`(${reason})`);
      expect(res.error?.message).toContain(message);
      expect(res.result).toEqual(payload);
    },
  );

  // Kills: always appending ': <message>', which leaves a dangling colon when
  // the condition carries no detail.
  test.each([
    ["absent", undefined],
    ["empty", ""],
  ] as const)(
    "R3 a refusal without a condition message (%s) omits the detail suffix",
    async (_label, message) => {
      const payload = applyPayload({
        action: "pending",
        phase: "Failed",
        serverPid: null,
        endpoint: null,
        conditions: [
          {
            type: "Applied",
            status: "False",
            reason: "EvictMinResidency",
            ...(message === undefined ? {} : { message }),
            lastTransitionTime: transition,
          },
        ],
      });
      const calls: RecordedCall[] = [];
      const caller = makeFakeCaller({ workloadApply: payload }, calls);

      const res = await dispatchWetApply(caller);

      expect(res.ok).toBe(false);
      expect(res.error).toEqual({
        code: "apply_refused",
        message: "workloadApply refused by the residency policy (EvictMinResidency)",
      });
      expect(res.result).toEqual(payload);
    },
  );

  // Drift guard: the dispatch-side reason set stays exactly the four reasons
  // workload.apply's residency gates write.
  test("R4 the mapped reasons are exactly the four the apply gate writes", async () => {
    const applySrc = readFileSync(join(import.meta.dir, "../src/workload/apply.ts"), "utf8");
    const written = [
      ...new Set(
        [...applySrc.matchAll(/reason: "(Evict(?:MinResidency|Cooldown)(?:Unknown)?)"/g)]
          .map((m) => m[1])
          .filter((reason): reason is string => reason !== undefined),
      ),
    ].sort();
    expect(written).toEqual([...RESIDENCY_REASONS].sort());

    for (const reason of RESIDENCY_REASONS) {
      const payload = applyPayload({
        action: "pending",
        phase: "Failed",
        serverPid: null,
        endpoint: null,
        conditions: [
          {
            type: "Applied",
            status: "False",
            reason,
            message: cooldownMessage,
            lastTransitionTime: transition,
          },
        ],
      });
      const calls: RecordedCall[] = [];
      const caller = makeFakeCaller({ workloadApply: payload }, calls);

      const res = await dispatchWetApply(caller);

      expect(res.ok, reason).toBe(false);
      expect(res.error, reason).toEqual({
        code: "apply_refused",
        message: `workloadApply refused by the residency policy (${reason}): ${cooldownMessage}`,
      });
    }
  });

  // Guard: a positive condition is not a refusal, even with a
  // residency-policy reason.
  test("G1 EvictCooldown with status True is not mapped", async () => {
    const payload = applyPayload({
      action: "unchanged",
      phase: "Running",
      serverPid: 123,
      endpoint: "http://127.0.0.1:8081",
      conditions: [
        {
          type: "Applied",
          status: "True",
          reason: "EvictCooldown",
          message: cooldownMessage,
          lastTransitionTime: transition,
        },
      ],
    });
    const calls: RecordedCall[] = [];
    const caller = makeFakeCaller({ workloadApply: payload }, calls);

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual(payload);
  });

  // Guard: ordinary eviction failures are not residency-policy refusals.
  test("G2 EvictStopFailed and EvictKindUnsupported stay ok", async () => {
    for (const reason of ["EvictStopFailed", "EvictKindUnsupported"] as const) {
      const payload = applyPayload({
        action: "pending",
        phase: "Failed",
        serverPid: null,
        endpoint: null,
        conditions: [
          {
            type: "Applied",
            status: "False",
            reason,
            message: "boom",
            lastTransitionTime: transition,
          },
        ],
      });
      const calls: RecordedCall[] = [];
      const caller = makeFakeCaller({ workloadApply: payload }, calls);

      const res = await dispatchWetApply(caller);

      expect(res.ok, reason).toBe(true);
      expect(res.error, reason).toBeUndefined();
      expect(res.result, reason).toEqual(payload);
    }
  });

  // Guard: dry-run remains a preview and never invokes workloadApply.
  test("G3 dry-run returns the preview without calling workloadApply", async () => {
    const payload = applyPayload({
      action: "unchanged",
      phase: "Running",
      serverPid: 123,
      endpoint: "http://127.0.0.1:8081",
      conditions: [
        {
          type: "EvictRefused",
          status: "False",
          reason: "EvictCooldown",
          message: cooldownMessage,
          lastTransitionTime: transition,
        },
      ],
    });
    const calls: RecordedCall[] = [];
    const caller = makeFakeCaller({ workloadApply: payload }, calls);

    const res = await dispatchOpsChatTool(caller, {
      name: "llamactl.workload.apply",
      arguments: { yaml: "x: 1" },
      dryRun: true,
    });

    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({ dryRun: true, wouldApply: { bytes: 4 } });
    expect(calls).toEqual([]);
  });

  // Guard: the stop-fence helper stays unaware of the residency-policy
  // reasons — they map through their own helper.
  test("G4 opsChatStopRefusal returns null for every residency-policy reason", () => {
    for (const reason of RESIDENCY_REASONS) {
      const payload = applyPayload({
        action: "pending",
        phase: "Failed",
        serverPid: null,
        endpoint: null,
        conditions: [
          {
            type: "Applied",
            status: "False",
            reason,
            message: cooldownMessage,
            lastTransitionTime: transition,
          },
        ],
      });

      expect(opsChatStopRefusal("llamactl.workload.apply", {}, payload), reason).toBeNull();
    }
  });

  // Guard: a stop-fence refusal keeps precedence over a residency-policy
  // refusal on the same payload.
  test("G5 StopRefused keeps precedence over EvictCooldown", async () => {
    const payload = applyPayload({
      action: "unchanged",
      phase: "Running",
      serverPid: 123,
      endpoint: "http://127.0.0.1:8081",
      conditions: [
        { type: "Applied", status: "True", reason: "unchanged", lastTransitionTime: transition },
        {
          type: "EvictRefused",
          status: "False",
          reason: "StopRefused",
          message: "serverStop refused: SessionsActive: s1",
          lastTransitionTime: transition,
        },
        {
          type: "EvictRefused",
          status: "False",
          reason: "EvictCooldown",
          message: cooldownMessage,
          lastTransitionTime: transition,
        },
      ],
    });
    const calls: RecordedCall[] = [];
    const caller = makeFakeCaller({ workloadApply: payload }, calls);

    const res = await dispatchWetApply(caller);

    expect(res.ok).toBe(false);
    expect(res.error).toEqual({
      code: "apply_refused",
      message:
        "workloadApply refused by the node stop fence (StopRefused): serverStop refused: SessionsActive: s1",
    });
  });

  // Guard: the mapping is scoped to workload.apply — the same payload on a
  // different tool stays a plain successful dispatch.
  test("G6 reconciler.kick with the same payload is not mapped", async () => {
    const payload = applyPayload({
      action: "pending",
      phase: "Failed",
      serverPid: null,
      endpoint: null,
      conditions: [
        {
          type: "Applied",
          status: "False",
          reason: "EvictCooldown",
          message: cooldownMessage,
          lastTransitionTime: transition,
        },
      ],
    });
    const calls: RecordedCall[] = [];
    const caller = makeFakeCaller({ reconcilerKick: payload }, calls);

    const res = await dispatchOpsChatTool(caller, {
      name: "llamactl.reconciler.kick",
      arguments: {},
      dryRun: false,
    });

    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual(payload);
    expect(calls).toEqual([{ method: "reconcilerKick", input: undefined }]);
  });
});
