// #284 (DF-11): `llamactl.residency.control` Ops Chat dispatch. Pins that the
// dry run forwards to the procedure's native preview rather than synthesizing
// one at this layer, that a wet run needs `confirm` before the caller is
// reached at all, and that every procedure refusal surfaces as a failed
// dispatch whose error code is the refusal reason with the payload preserved.
//
// Hermetic by construction: a recording fake caller carries the forwarding and
// refusal-mapping cases, and the unmounted in-process router caller (no managed
// launch admission in the context) carries the end-to-end cases — it refuses
// with ManagedControlUnavailable before touching disk, processes or the network.
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type Caller,
  dispatchOpsChatTool,
  KNOWN_OPS_CHAT_TOOLS,
  OPS_CHAT_TOOLS,
  type OpsChatDispatchResult,
  type OpsChatToolName,
  toolTier,
} from "../src/ops-chat/dispatch.js";
import {
  RESIDENCY_CONTROL_TOOL,
  residencyControlInput,
} from "../src/residency/managed-operator-control.js";
import { router } from "../src/router.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const TOOL: OpsChatToolName = RESIDENCY_CONTROL_TOOL;
const NODE = "local";
const WORKLOAD = "chat-a";

const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
] as const;

type RecordedCall = { method: string; input: unknown };

let runtimeDir = "";
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-opschat-residency-control-"));
  savedEnv = {};
  for (const key of ROUTER_ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: join(runtimeDir, "workloads"),
    LLAMACTL_CONFIG: join(runtimeDir, "config-missing"),
    DEV_STORAGE: join(runtimeDir, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(runtimeDir, "residency-state", "operations.sqlite"),
    LLAMACTL_NODE_NAME: NODE,
  });
  setResidencyLeaseRegistry(null);
});

afterEach(() => {
  setResidencyLeaseRegistry(null);
  rmSync(runtimeDir, { recursive: true, force: true });
  for (const key of ROUTER_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  runtimeDir = "";
});

/** Recording fake caller: replies with `reply` and remembers what dispatch sent. */
function fakeControlCaller(reply: unknown, calls: RecordedCall[]): Caller {
  const stubs: Record<string, (input: unknown) => Promise<unknown>> = {
    residencyControl: async (input: unknown): Promise<unknown> => {
      await Promise.resolve();
      calls.push({ method: "residencyControl", input });
      return reply;
    },
  };
  return { ...stubs } as unknown as Caller;
}

async function dispatchControl(
  caller: Caller,
  args: Record<string, unknown>,
  dryRun: boolean,
): Promise<OpsChatDispatchResult> {
  return await dispatchOpsChatTool(caller, { name: TOOL, arguments: args, dryRun });
}

function payload(d: OpsChatDispatchResult): Record<string, unknown> {
  return d.result as Record<string, unknown>;
}

describe("llamactl.residency.control Ops Chat dispatch", () => {
  test("RC1 registry: advertised as mutation-destructive on mcp + ops-chat", () => {
    expect(RESIDENCY_CONTROL_TOOL).toBe("llamactl.residency.control");
    const entry = OPS_CHAT_TOOLS.find((tool) => (tool.name as string) === TOOL);
    expect(entry?.tier).toBe("mutation-destructive");
    expect(entry?.surfaces).toEqual(["mcp", "ops-chat"]);
    expect((KNOWN_OPS_CHAT_TOOLS as readonly string[]).includes(TOOL)).toBe(true);
    expect(toolTier(TOOL)).toBe("mutation-destructive");
  });

  // Kills: dispatch synthesizing a `wouldLoad` preview for the control tool
  // instead of forwarding dryRun to the procedure that owns the preview.
  test("RC2 dry run forwards the procedure's native preview", async () => {
    const preview = {
      action: "load",
      node: NODE,
      workload: WORKLOAD,
      ok: true,
      outcome: "preview",
    };
    const calls: RecordedCall[] = [];
    const d = await dispatchControl(
      fakeControlCaller(preview, calls),
      {
        action: "load",
        node: NODE,
        workload: WORKLOAD,
      },
      true,
    );

    expect(d.ok).toBe(true);
    expect(d.tier).toBe("mutation-destructive");
    expect(d.error).toBeUndefined();
    expect(d.result).toEqual(preview);
    expect(payload(d)["outcome"]).toBe("preview");
    expect("wouldLoad" in payload(d)).toBe(false);
    expect("wouldUnload" in payload(d)).toBe(false);
    expect(calls).toEqual([
      {
        method: "residencyControl",
        input: { action: "load", node: NODE, workload: WORKLOAD, dryRun: true, confirm: false },
      },
    ]);
  });

  // Kills: dropping dispatch's confirm gate so a wet control reaches the
  // procedure, and dropping the refusal mapping so it would read as success.
  test("RC3 wet run without confirm is refused and never reaches the procedure", async () => {
    const calls: RecordedCall[] = [];
    const d = await dispatchControl(
      fakeControlCaller(
        { action: "load", node: NODE, workload: WORKLOAD, ok: true, outcome: "completed" },
        calls,
      ),
      { action: "load", node: NODE, workload: WORKLOAD },
      false,
    );

    expect(d.tier).toBe("mutation-destructive");
    expect(d.ok).toBe(false);
    expect(d.error).toEqual({
      code: "ConfirmationRequired",
      message: "Managed residency control refused (ConfirmationRequired)",
    });
    expect(calls).toEqual([]);

    const procedure = await router.createCaller({}).residencyControl({
      action: "load",
      node: NODE,
      workload: WORKLOAD,
      dryRun: false,
    });
    expect(procedure).toEqual({
      action: "load",
      node: NODE,
      workload: WORKLOAD,
      ok: false,
      reason: "ConfirmationRequired",
    });
    expect(d.result).toEqual(procedure);
  });

  // Kills: letting the tool arguments flip a dry run into a wet run, or an
  // argument `dryRun: true` launder a wet dispatch into a preview.
  test("RC4 the dispatch dryRun flag wins over the tool arguments", async () => {
    const preview = {
      action: "unload",
      node: NODE,
      workload: WORKLOAD,
      ok: true,
      outcome: "preview",
    };

    const dryCalls: RecordedCall[] = [];
    const laundered = await dispatchControl(
      fakeControlCaller(preview, dryCalls),
      { action: "unload", node: NODE, workload: WORKLOAD, dryRun: false, confirm: true },
      true,
    );
    expect(laundered.ok).toBe(true);
    expect(laundered.result).toEqual(preview);
    expect(dryCalls).toEqual([
      {
        method: "residencyControl",
        input: {
          action: "unload",
          node: NODE,
          workload: WORKLOAD,
          dryRun: true,
          confirm: true,
        },
      },
    ]);

    const wet = {
      action: "unload",
      node: NODE,
      workload: WORKLOAD,
      ok: true,
      outcome: "completed",
    };
    const calls: RecordedCall[] = [];
    const flipped = await dispatchControl(
      fakeControlCaller(wet, calls),
      {
        action: "unload",
        node: NODE,
        workload: WORKLOAD,
        dryRun: true,
      },
      false,
    );
    expect(flipped.ok).toBe(false);
    expect(flipped.error?.code).toBe("ConfirmationRequired");
    expect(calls).toEqual([]);
  });

  // Kills: dropping `confirm` / `drainTimeoutMs` on the forwarded wet input,
  // which would silently change the unload the operator approved.
  test("RC5 wet run with confirm forwards drainTimeoutMs for unload", async () => {
    const completed = {
      action: "unload",
      node: NODE,
      workload: WORKLOAD,
      ok: true,
      outcome: "completed",
    };
    const calls: RecordedCall[] = [];
    const d = await dispatchControl(
      fakeControlCaller(completed, calls),
      {
        action: "unload",
        node: NODE,
        workload: WORKLOAD,
        confirm: true,
        drainTimeoutMs: 5_000,
      },
      false,
    );

    expect(d.tier).toBe("mutation-destructive");
    expect(d.ok).toBe(true);
    expect(d.error).toBeUndefined();
    expect(d.result).toEqual(completed);
    expect(calls).toEqual([
      {
        method: "residencyControl",
        input: {
          action: "unload",
          node: NODE,
          workload: WORKLOAD,
          dryRun: false,
          confirm: true,
          drainTimeoutMs: 5_000,
        },
      },
    ]);
  });

  // Kills: reporting a refused control as ok:true, and re-wording the code so
  // the console can no longer branch on the refusal reason.
  test("RC6 procedure refusals map to the refusal reason and keep the payload", async () => {
    const refusals: Record<string, unknown>[] = [
      { reason: "LeasesActive", activeCount: 2 },
      { reason: "DrainInProgress" },
      { reason: "NodeBusy" },
      { reason: "WorkloadProtected" },
      { reason: "ManagedResidentUnverified" },
      { reason: "ControllerActive" },
    ];

    for (const refusal of refusals) {
      const reason = String(refusal["reason"]);
      const result = { action: "unload", node: NODE, workload: WORKLOAD, ok: false, ...refusal };
      const calls: RecordedCall[] = [];
      const d = await dispatchControl(
        fakeControlCaller(result, calls),
        {
          action: "unload",
          node: NODE,
          workload: WORKLOAD,
          confirm: true,
        },
        false,
      );

      expect(d.tier).toBe("mutation-destructive");
      expect(d.ok).toBe(false);
      expect(d.error).toEqual({
        code: reason,
        message: `Managed residency control refused (${reason})`,
      });
      expect(d.result).toEqual(result);
      expect(calls).toHaveLength(1);
    }
  });

  // Kills: a fix that treats every ok field or every `reason` key as a refusal,
  // which would fail a preview or a completed control.
  test("RC7 accepted control results stay successful dispatches", async () => {
    const accepted: { result: unknown; arguments: Record<string, unknown>; dryRun: boolean }[] = [
      {
        result: { action: "load", node: NODE, workload: WORKLOAD, ok: true, outcome: "preview" },
        arguments: { action: "load", node: NODE, workload: WORKLOAD },
        dryRun: true,
      },
      {
        result: {
          action: "unload",
          node: NODE,
          workload: WORKLOAD,
          ok: true,
          outcome: "completed",
        },
        arguments: { action: "unload", node: NODE, workload: WORKLOAD, confirm: true },
        dryRun: false,
      },
    ];

    for (const { result, arguments: args, dryRun } of accepted) {
      const calls: RecordedCall[] = [];
      const d = await dispatchControl(fakeControlCaller(result, calls), args, dryRun);

      expect(d.ok).toBe(true);
      expect(d.error).toBeUndefined();
      expect(d.result).toEqual(result);
      expect(calls).toHaveLength(1);
    }
  });

  // Kills: an unmounted control (no managed launch admission in the context)
  // dispatched as a success, and a dispatch that hides the procedure payload.
  test("RC8 an unmounted control is a refused dispatch on the router caller", async () => {
    const caller = router.createCaller({});
    const cases: { arguments: Record<string, unknown>; dryRun: boolean }[] = [
      {
        arguments: { action: "load", node: NODE, workload: WORKLOAD },
        dryRun: true,
      },
      {
        arguments: { action: "unload", node: NODE, workload: WORKLOAD, confirm: true },
        dryRun: false,
      },
    ];

    for (const c of cases) {
      const d = await dispatchControl(caller, c.arguments, c.dryRun);

      expect(d.tier).toBe("mutation-destructive");
      expect(d.ok).toBe(false);
      expect(d.error).toEqual({
        code: "ManagedControlUnavailable",
        message: "Managed residency control refused (ManagedControlUnavailable)",
      });
      expect(payload(d)["reason"]).toBe("ManagedControlUnavailable");
      expect(payload(d)["action"]).toBe(c.arguments["action"]);
      expect(payload(d)["workload"]).toBe(WORKLOAD);
      expect(d.result).toEqual(
        await caller.residencyControl(
          residencyControlInput.parse({ ...c.arguments, dryRun: c.dryRun }),
        ),
      );
    }
  });

  // Kills: loosening the tool input schema (unknown keys accepted, action enum
  // widened, name pattern dropped) so a malformed call reaches the procedure.
  test("RC9 invalid input is rejected before the procedure", async () => {
    const cases: { arguments: Record<string, unknown>; contains: string }[] = [
      { arguments: { node: NODE, workload: WORKLOAD }, contains: '"action"' },
      { arguments: { action: "restart", node: NODE, workload: WORKLOAD }, contains: '"action"' },
      { arguments: { action: "load", workload: WORKLOAD }, contains: '"node"' },
      { arguments: { action: "load", node: "", workload: WORKLOAD }, contains: '"node"' },
      { arguments: { action: "load", node: NODE }, contains: '"workload"' },
      { arguments: { action: "load", node: NODE, workload: "Chat A" }, contains: '"workload"' },
      {
        arguments: { action: "load", node: NODE, workload: WORKLOAD, targets: [WORKLOAD] },
        contains: "targets",
      },
      {
        arguments: { action: "load", node: NODE, workload: WORKLOAD, drainTimeoutMs: 1_000 },
        contains: "drainTimeoutMs is only supported for unload",
      },
      {
        arguments: { action: "unload", node: NODE, workload: WORKLOAD, drainTimeoutMs: 0 },
        contains: '"drainTimeoutMs"',
      },
      {
        arguments: { action: "unload", node: NODE, workload: WORKLOAD, drainTimeoutMs: 60_001 },
        contains: '"drainTimeoutMs"',
      },
    ];

    for (const dryRun of [true, false]) {
      for (const c of cases) {
        const calls: RecordedCall[] = [];
        const d = await dispatchControl(
          fakeControlCaller({ ok: true }, calls),
          c.arguments,
          dryRun,
        );

        expect(d.tier).toBe("mutation-destructive");
        expect(d.ok).toBe(false);
        expect(d.error?.code).toBe("dispatch_error");
        expect(d.error?.message).toContain(c.contains);
        expect(d.result).toBeUndefined();
        expect(calls).toEqual([]);
      }
    }
  });
});
