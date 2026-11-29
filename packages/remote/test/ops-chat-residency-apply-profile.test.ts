// #284 (DF-11): `llamactl.residency.applyProfile` Ops Chat dispatch — RED
// tests pinning the operator profile switch as a mutation-destructive tool.
// At the pinned base the dispatch returns unknown_tool, so every case fails
// BY ASSERTION — never by import or type error.
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResidencyApplyProfileResult } from "../src/residency/apply-profile.js";

import {
  type Caller,
  dispatchOpsChatTool,
  KNOWN_OPS_CHAT_TOOLS,
  OPS_CHAT_TOOLS,
  type OpsChatDispatchResult,
  type OpsChatToolName,
  toolTier,
} from "../src/ops-chat/dispatch.js";
import * as applyProfileNs from "../src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../src/residency/store.js";
import { router } from "../src/router.js";
import { existsSync, mkdtempSync, rmSync } from "../src/safe-fs.js";
import { saveNodeRun } from "../src/workload/noderun-store.js";
import { type ModelRun, ModelRunSchema } from "../src/workload/schema.js";
import { saveWorkload } from "../src/workload/store.js";

const TOOL = "llamactl.residency.applyProfile";
const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
] as const;
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";

type StepOutcome = { ok: true } | { ok: false; detail: string };

type ApplyProfileSteps = {
  stop: (workload: string) => Promise<StepOutcome>;
  start: (workload: string) => Promise<StepOutcome>;
};

type ApplyProfileModule = {
  __setResidencyApplyProfileStepsForTests?: (steps: ApplyProfileSteps | null) => void;
  __residencyInFlightSwitchIdsForTests?: () => string[];
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

type SettledApply =
  | { status: "fulfilled"; result: ResidencyApplyProfileResult }
  | { status: "rejected"; error: unknown };

type StartedSwitch = {
  operationId: string;
  release: () => void;
  settled: Promise<SettledApply>;
};

let tmp = "";
let workloadsDir = "";
let storePath = "";
let savedEnv: Record<string, string | undefined> = {};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function runManifest(
  name: string,
  options: {
    profiles?: string;
    phase?: "Pending" | "Running" | "Failed" | "Stopped";
    expectedMemoryGiB?: number;
  } = {},
): ModelRun {
  const annotations =
    options.profiles === undefined ? undefined : { [PROFILES_ANNOTATION]: options.profiles };
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      ...(annotations === undefined ? {} : { annotations }),
    },
    spec: {
      node: "local",
      enabled: true,
      target: { kind: "rel", value: "org/repo/run.gguf" },
      ...(options.expectedMemoryGiB === undefined
        ? {}
        : { resources: { expectedMemoryGiB: options.expectedMemoryGiB } }),
    },
    ...(options.phase === undefined
      ? {}
      : {
          status: {
            phase: options.phase,
            lastTransitionTime: "2026-01-01T00:00:00.000Z",
          },
        }),
  });
}

function seedRouterFixture(): void {
  saveWorkload(
    runManifest("chat-a", { profiles: "chat", phase: "Running", expectedMemoryGiB: 10 }),
    workloadsDir,
  );
  saveWorkload(
    runManifest("code-b", { profiles: "code", phase: "Stopped", expectedMemoryGiB: 12 }),
    workloadsDir,
  );
  saveNodeRun(
    {
      apiVersion: "llamactl/v1",
      kind: "NodeRun",
      metadata: { name: "local", labels: {} },
      spec: { node: "local", budget: { memoryGiB: 24 }, infra: [] },
    },
    workloadsDir,
  );
}

function applyProfileModule(): ApplyProfileModule {
  return applyProfileNs;
}

function installSteps(steps: ApplyProfileSteps): void {
  const setSteps = applyProfileModule().__setResidencyApplyProfileStepsForTests;
  expect(typeof setSteps).toBe("function");
  setSteps?.(steps);
}

function resetStepsSeam(): void {
  const reset = applyProfileModule().__setResidencyApplyProfileStepsForTests;
  if (typeof reset === "function") {
    reset(null);
  }
}

function inFlightSwitchIds(): string[] {
  const ids = applyProfileModule().__residencyInFlightSwitchIdsForTests;
  expect(typeof ids).toBe("function");
  return typeof ids === "function" ? ids() : [];
}

function recordingSteps(stepCalls: string[]): ApplyProfileSteps {
  return {
    stop: (workload): Promise<StepOutcome> => {
      stepCalls.push(`stop:${workload}`);
      return Promise.resolve({ ok: true });
    },
    start: (workload): Promise<StepOutcome> => {
      stepCalls.push(`start:${workload}`);
      return Promise.resolve({ ok: true });
    },
  };
}

function blockingSteps(): {
  steps: ApplyProfileSteps;
  entered: Promise<undefined>;
  release: Deferred<undefined>;
} {
  const entered = deferred<undefined>();
  const release = deferred<undefined>();
  return {
    steps: {
      stop: (): Promise<StepOutcome> => {
        entered.resolve(undefined);
        return release.promise.then((): StepOutcome => ({ ok: true }));
      },
      start: (): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
    },
    entered: entered.promise,
    release,
  };
}

function settleApply(pending: Promise<ResidencyApplyProfileResult>): Promise<SettledApply> {
  return pending.then(
    (result): SettledApply => ({ status: "fulfilled", result }),
    (error: unknown): SettledApply => ({ status: "rejected", error }),
  );
}

async function startInflightSwitch(caller: Caller): Promise<StartedSwitch> {
  const blocking = blockingSteps();
  installSteps(blocking.steps);
  const pending = caller.residencyApplyProfile({
    node: "local",
    to: "code",
    dryRun: false,
    confirm: true,
  });
  const settled = settleApply(pending);
  try {
    await blocking.entered;
    const ids = inFlightSwitchIds();
    expect(ids).toHaveLength(1);
    const operationId = ids[0] ?? "";
    expect(operationId).not.toBe("");
    return {
      operationId,
      release: (): void => {
        blocking.release.resolve(undefined);
      },
      settled,
    };
  } catch (error) {
    blocking.release.resolve(undefined);
    await settled;
    throw error;
  }
}

function fulfilledApply(settled: SettledApply | null): ResidencyApplyProfileResult {
  expect(settled?.status).toBe("fulfilled");
  if (settled?.status !== "fulfilled") {
    throw new Error("residencyApplyProfile did not fulfill");
  }
  return settled.result;
}

function readOperationOutcome(operationId: string): string | null {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    return store.getOperation(operationId)?.outcome ?? null;
  } finally {
    store.close();
  }
}

async function dispatchApply(
  caller: Caller,
  input: { arguments: Record<string, unknown>; dryRun: boolean },
): Promise<OpsChatDispatchResult> {
  return await dispatchOpsChatTool(caller, {
    name: TOOL,
    arguments: input.arguments,
    dryRun: input.dryRun,
  });
}

function applyPayload(d: OpsChatDispatchResult): Partial<ResidencyApplyProfileResult> | undefined {
  return d.result as Partial<ResidencyApplyProfileResult> | undefined;
}

describe("llamactl.residency.applyProfile Ops Chat dispatch", () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "llamactl-opschat-residency-apply-"));
    workloadsDir = join(tmp, "workloads");
    storePath = join(tmp, "residency-state", "operations.sqlite");
    savedEnv = {};
    for (const key of ROUTER_ENV_KEYS) savedEnv[key] = process.env[key];
    Object.assign(process.env, {
      LLAMACTL_WORKLOADS_DIR: workloadsDir,
      LLAMACTL_CONFIG: join(tmp, "config-missing"),
      DEV_STORAGE: join(tmp, "dev"),
      LLAMACTL_RESIDENCY_STORE: storePath,
      LLAMACTL_NODE_NAME: "local",
    });
    setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    setResidencyLeaseRegistry(null);
  });

  afterEach(() => {
    resetStepsSeam();
    setResidencyLeaseRegistry(null);
    setSystemTime();
    rmSync(tmp, { recursive: true, force: true });
    for (const key of ROUTER_ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
    tmp = "";
  });

  test("AP1 registry: advertised as mutation-destructive on mcp + ops-chat", () => {
    const entry = OPS_CHAT_TOOLS.find((tool) => (tool.name as string) === TOOL);
    expect(entry?.tier).toBe("mutation-destructive");
    expect(entry?.surfaces).toEqual(["mcp", "ops-chat"]);
    expect((KNOWN_OPS_CHAT_TOOLS as readonly string[]).includes(TOOL)).toBe(true);
    expect(toolTier(TOOL as unknown as OpsChatToolName)).toBe("mutation-destructive");
  });

  test("AP2 dry run is native and inert", async () => {
    seedRouterFixture();
    const stepCalls: string[] = [];
    installSteps(recordingSteps(stepCalls));
    const caller = router.createCaller({});

    const d = await dispatchApply(caller, {
      arguments: { node: "local", to: "code", from: "chat", confirm: true, dryRun: false },
      dryRun: true,
    });

    expect(d.tier).toBe("mutation-destructive");
    expect(d.ok).toBe(true);
    const r = applyPayload(d);
    expect(r?.dryRun).toBe(true);
    expect(r?.outcome).toBe("dry-run");
    expect(r?.operationId ?? null).toBe(null);
    const steps = r?.steps ?? [];
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      expect(step.status).toBe("planned");
    }
    expect(d.result).toEqual(
      await caller.residencyApplyProfile({
        node: "local",
        to: "code",
        from: "chat",
        dryRun: true,
      }),
    );
    expect(stepCalls).toEqual([]);
    expect(existsSync(storePath)).toBe(false);
  });

  test("AP3 wet run executes the planned stops and starts", async () => {
    seedRouterFixture();
    const stepCalls: string[] = [];
    installSteps(recordingSteps(stepCalls));
    const caller = router.createCaller({});

    const d = await dispatchApply(caller, {
      arguments: { node: "local", to: "code", confirm: true },
      dryRun: false,
    });

    expect(d.tier).toBe("mutation-destructive");
    expect(d.ok).toBe(true);
    expect(d.error).toBeUndefined();
    const r = applyPayload(d);
    expect(r?.dryRun).toBe(false);
    expect(r?.outcome).toBe("stops-and-starts-ran");
    expect(r?.ok).toBe(true);
    const operationId = r?.operationId ?? null;
    expect(typeof operationId).toBe("string");
    expect(operationId).not.toBe("");
    if (typeof operationId === "string" && operationId !== "") {
      expect(readOperationOutcome(operationId)).toBe("succeeded");
    }
    expect(stepCalls).toContain("stop:chat-a");
    expect(stepCalls).toContain("start:code-b");
  });

  test("a wet profile switch requires explicit confirmation", async () => {
    seedRouterFixture();
    const stepCalls: string[] = [];
    installSteps(recordingSteps(stepCalls));
    const d = await dispatchApply(router.createCaller({}), {
      arguments: { node: "local", to: "code" },
      dryRun: false,
    });

    expect(d.ok).toBe(false);
    expect(d.error?.code).toBe("ConfirmationRequired");
    expect(stepCalls).toEqual([]);
    expect(existsSync(storePath)).toBe(false);
  });

  test("AP4 wet refusal when this process does not serve the node", async () => {
    process.env["LLAMACTL_NODE_NAME"] = "other";
    seedRouterFixture();
    const stepCalls: string[] = [];
    installSteps(recordingSteps(stepCalls));
    const caller = router.createCaller({});

    const d = await dispatchApply(caller, {
      arguments: { node: "local", to: "code", confirm: true },
      dryRun: false,
    });

    expect(d.tier).toBe("mutation-destructive");
    expect(d.ok).toBe(false);
    expect(d.error).toEqual({
      code: "apply_profile_refused",
      message:
        "residencyApplyProfile refused (NotServingNode): node local is not served by this process (serving other)",
    });
    const r = applyPayload(d);
    expect(r?.refusal?.reason).toBe("NotServingNode");
    expect(stepCalls).toEqual([]);
    expect(existsSync(storePath)).toBe(false);
  });

  test("AP5 refusals while a switch is in flight preserve the in-flight id", async () => {
    seedRouterFixture();
    const caller = router.createCaller({});
    const started = await startInflightSwitch(caller);
    let settled: SettledApply | null = null;

    try {
      for (const dryRun of [true, false]) {
        const d = await dispatchApply(caller, {
          arguments: { node: "local", to: "code", confirm: true },
          dryRun,
        });

        expect(d.tier).toBe("mutation-destructive");
        expect(d.ok).toBe(false);
        expect(d.error?.code).toBe("apply_profile_refused");
        const r = applyPayload(d);
        expect(d.error?.message).toBe(
          `residencyApplyProfile ${String(r?.outcome)} (${String(r?.refusal?.reason)}): ${String(r?.refusal?.detail)}`,
        );
        expect(typeof r?.refusal?.reason).toBe("string");
        expect((r?.refusal?.reason ?? "").length).toBeGreaterThan(0);
        expect(r?.inFlightOperationId ?? r?.busy?.operationId).toBe(started.operationId);
      }
    } finally {
      started.release();
      settled = await started.settled;
    }

    expect(fulfilledApply(settled).outcome).toBe("stops-and-starts-ran");
    expect(readOperationOutcome(started.operationId)).toBe("succeeded");
  });

  test("AP6 missing or empty node/to is rejected before the procedure", async () => {
    const caller = router.createCaller({});
    const cases: { arguments: Record<string, unknown>; path: "node" | "to" }[] = [
      { arguments: {}, path: "node" },
      { arguments: { node: "" }, path: "node" },
      { arguments: { node: "local" }, path: "to" },
      { arguments: { node: "local", to: "" }, path: "to" },
    ];

    for (const dryRun of [true, false]) {
      for (const c of cases) {
        const d = await dispatchApply(caller, { arguments: c.arguments, dryRun });

        expect(d.tier).toBe("mutation-destructive");
        expect(d.ok).toBe(false);
        expect(d.error?.code).toBe("dispatch_error");
        expect(d.error?.message).toContain(`"${c.path}"`);
      }
    }
    expect(existsSync(storePath)).toBe(false);
  });

  test("AP7 optional from is forwarded when present and validated", async () => {
    seedRouterFixture();
    const caller = router.createCaller({});
    for (const from of [undefined, "chat"]) {
      const d = await dispatchApply(caller, {
        arguments: { node: "local", to: "code", ...(from === undefined ? {} : { from }) },
        dryRun: true,
      });
      expect(d.tier).toBe("mutation-destructive");
      expect(d.ok).toBe(true);
      expect(applyPayload(d)?.from).toBe(from ?? null);
    }
    for (const from of ["", 42]) {
      const d = await dispatchApply(caller, {
        arguments: { node: "local", to: "code", from },
        dryRun: true,
      });
      expect(d.ok).toBe(false);
      expect(d.error?.message).toContain('"from"');
    }
  });

  test("AP8 wet step failure is a failed dispatch", async () => {
    seedRouterFixture();
    const stepCalls: string[] = [];
    installSteps({
      stop: (workload): Promise<StepOutcome> => {
        stepCalls.push(`stop:${workload}`);
        return Promise.resolve({ ok: false, detail: "boom" });
      },
      start: (workload): Promise<StepOutcome> => {
        stepCalls.push(`start:${workload}`);
        return Promise.resolve({ ok: true });
      },
    });
    const caller = router.createCaller({});

    const d = await dispatchApply(caller, {
      arguments: { node: "local", to: "code", confirm: true },
      dryRun: false,
    });

    expect(d.tier).toBe("mutation-destructive");
    expect(d.ok).toBe(false);
    expect(d.error).toEqual({
      code: "apply_profile_failed",
      message: "residencyApplyProfile failed at stop chat-a: boom",
    });
    const r = applyPayload(d);
    expect(r?.ok).toBe(false);
    expect(r?.outcome).toBe("failed");
    expect(
      (r?.steps ?? []).some(
        (step) =>
          step.action === "stop" &&
          step.workload === "chat-a" &&
          step.status === "failed" &&
          step.detail === "boom",
      ),
    ).toBe(true);
    const operationId = r?.operationId ?? null;
    expect(typeof operationId).toBe("string");
    expect(operationId).not.toBe("");
    if (typeof operationId === "string" && operationId !== "") {
      expect(readOperationOutcome(operationId)).toBe("failed");
    }
  });

  test("AP9 cancelled switch started through Ops Chat is a failed dispatch", async () => {
    seedRouterFixture();
    const caller = router.createCaller({});
    const blocking = blockingSteps();
    installSteps(blocking.steps);
    const pending = dispatchApply(caller, {
      arguments: { node: "local", to: "code", confirm: true },
      dryRun: false,
    });
    let id: string | undefined;
    let d: OpsChatDispatchResult | undefined;

    try {
      expect(
        await Promise.race([blocking.entered.then(() => "entered"), pending.then(() => "settled")]),
      ).toBe("entered");
      id = inFlightSwitchIds()[0];
      expect(typeof id).toBe("string");
      expect(id ?? "").not.toBe("");
      if (typeof id === "string" && id !== "") {
        await caller.residencyCancelOperation({ operationId: id, confirm: true });
      }
    } finally {
      blocking.release.resolve(undefined);
      d = await pending;
    }

    expect(d.tier).toBe("mutation-destructive");
    expect(d.ok).toBe(false);
    expect(d.error?.code).toBe("apply_profile_failed");
    expect(d.error?.message.startsWith("residencyApplyProfile cancelled")).toBe(true);
    const r = applyPayload(d);
    expect(r?.outcome).toBe("cancelled");
    expect(r?.operationId).toBe(id);
    if (typeof id === "string" && id !== "") {
      expect(readOperationOutcome(id)).toBe("cancelled");
    }
  });
});
