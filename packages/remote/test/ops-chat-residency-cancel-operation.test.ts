// `llamactl.residency.cancelOperation` Ops Chat dispatch tests. The dry-run
// cases pin the preview route (Part of #284): dispatch must use the read-only
// residencyCancelOperationPreview query, never a synthesized wouldCancel
// payload or the wet cancel.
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

const TOOL = "llamactl.residency.cancelOperation";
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

function immediateSteps(): ApplyProfileSteps {
  return {
    stop: (): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
    start: (): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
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

async function dispatchCancel(
  caller: Caller,
  input: { arguments: Record<string, unknown>; dryRun: boolean },
): Promise<OpsChatDispatchResult> {
  return await dispatchOpsChatTool(caller, {
    name: TOOL,
    arguments: input.arguments,
    dryRun: input.dryRun,
  });
}

describe("llamactl.residency.cancelOperation Ops Chat dispatch", () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "llamactl-opschat-residency-cancel-"));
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

  test("C1 registry: advertised as mutation-destructive on mcp + ops-chat", () => {
    const entry = OPS_CHAT_TOOLS.find((tool) => (tool.name as string) === TOOL);
    expect(entry?.tier).toBe("mutation-destructive");
    expect(entry?.surfaces).toEqual(["mcp", "ops-chat"]);
    expect((KNOWN_OPS_CHAT_TOOLS as readonly string[]).includes(TOOL)).toBe(true);
    expect(toolTier(TOOL as unknown as OpsChatToolName)).toBe("mutation-destructive");
  });

  test("C2 dry run never cancels an in-flight switch", async () => {
    seedRouterFixture();
    const caller = router.createCaller({});
    const started = await startInflightSwitch(caller);
    let dispatched: OpsChatDispatchResult | undefined;
    let idsAfterDispatch: string[] = [];
    let settled: SettledApply | null = null;
    try {
      dispatched = await dispatchCancel(caller, {
        arguments: { operationId: started.operationId },
        dryRun: true,
      });
      idsAfterDispatch = inFlightSwitchIds();
    } finally {
      started.release();
      settled = await started.settled;
    }

    expect(dispatched.ok).toBe(true);
    expect(dispatched.tier).toBe("mutation-destructive");
    const payload = dispatched.result as Record<string, unknown> | undefined;
    expect(payload?.["outcome"]).toBe("would-request-cancel");
    expect(payload?.["dryRun"]).toBe(true);
    expect(payload?.["ok"]).toBe(true);
    expect(payload?.["operationId"]).toBe(started.operationId);
    expect(String(payload?.["detail"])).toContain("nothing was aborted");
    expect(payload !== undefined && "wouldCancel" in payload).toBe(false);
    expect(idsAfterDispatch).toContain(started.operationId);
    const applied = fulfilledApply(settled);
    expect(applied.outcome).toBe("stops-and-starts-ran");
    expect(readOperationOutcome(started.operationId)).toBe("succeeded");
  });

  test("C3 wet run requests cancellation of an in-flight switch", async () => {
    seedRouterFixture();
    const caller = router.createCaller({});
    const started = await startInflightSwitch(caller);
    let dispatched: OpsChatDispatchResult | undefined;
    let settled: SettledApply | null = null;
    try {
      dispatched = await dispatchCancel(caller, {
        arguments: { operationId: started.operationId },
        dryRun: false,
      });
    } finally {
      started.release();
      settled = await started.settled;
    }

    expect(dispatched.ok).toBe(true);
    expect(dispatched.tier).toBe("mutation-destructive");
    const payload = dispatched.result as { outcome?: string; operationId?: string } | undefined;
    expect(payload?.outcome).toBe("cancel-requested");
    expect(payload?.operationId).toBe(started.operationId);
    const applied = fulfilledApply(settled);
    expect(applied.outcome).toBe("cancelled");
    expect(readOperationOutcome(started.operationId)).toBe("cancelled");
  });

  test("C4 not-found refusal preserves the procedure payload without creating the store", async () => {
    const caller = router.createCaller({});
    const dispatched = await dispatchCancel(caller, {
      arguments: { operationId: "op-missing" },
      dryRun: false,
    });

    expect(dispatched.ok).toBe(false);
    expect(dispatched.tier).toBe("mutation-destructive");
    expect(dispatched.error).toEqual({
      code: "cancel_refused",
      message:
        "residencyCancelOperation not-found: no residency operation op-missing in the node-local store",
    });
    const payload = dispatched.result as { outcome?: string; operationId?: string } | undefined;
    expect(payload?.outcome).toBe("not-found");
    expect(payload?.operationId).toBe("op-missing");
    expect(existsSync(storePath)).toBe(false);
  });

  test("C5 already-terminal refusal reports the recorded outcome", async () => {
    seedRouterFixture();
    const caller = router.createCaller({});
    installSteps(immediateSteps());
    const applied = await caller.residencyApplyProfile({
      node: "local",
      to: "code",
      dryRun: false,
      confirm: true,
    });
    expect(applied.outcome).toBe("stops-and-starts-ran");
    const operationId = applied.operationId ?? "";
    expect(operationId).not.toBe("");

    const dispatched = await dispatchCancel(caller, {
      arguments: { operationId },
      dryRun: false,
    });

    expect(dispatched.ok).toBe(false);
    expect(dispatched.tier).toBe("mutation-destructive");
    expect(dispatched.error?.code).toBe("cancel_refused");
    const payload = dispatched.result as
      | { outcome?: string; operationId?: string; recordedOutcome?: string }
      | undefined;
    expect(payload?.outcome).toBe("already-terminal");
    expect(payload?.operationId).toBe(operationId);
    expect(payload?.recordedOutcome).toBe("succeeded");
  });

  test("C6 missing or empty operationId is rejected before the procedure", async () => {
    const caller = router.createCaller({});
    for (const dryRun of [true, false]) {
      for (const args of [{} as Record<string, unknown>, { operationId: "" }]) {
        const dispatched = await dispatchCancel(caller, { arguments: args, dryRun });
        expect(dispatched.ok).toBe(false);
        expect(dispatched.tier).toBe("mutation-destructive");
        expect(dispatched.error?.message).toBe("missing required argument: operationId");
      }
    }
    expect(existsSync(storePath)).toBe(false);
  });

  test("C7 dry run of an unknown id is a cancel_refused preview without creating the store", async () => {
    const caller = router.createCaller({});
    const dispatched = await dispatchCancel(caller, {
      arguments: { operationId: "op-missing" },
      dryRun: true,
    });

    expect(dispatched.ok).toBe(false);
    expect(dispatched.tier).toBe("mutation-destructive");
    expect(dispatched.error).toEqual({
      code: "cancel_refused",
      message:
        "residencyCancelOperation not-found: no residency operation op-missing in the node-local store",
    });
    const payload = dispatched.result as Record<string, unknown> | undefined;
    expect(payload?.["outcome"]).toBe("not-found");
    expect(payload?.["dryRun"]).toBe(true);
    expect(payload?.["operationId"]).toBe("op-missing");
    expect(existsSync(storePath)).toBe(false);
  });

  test("C8 dry run of a finished switch reports already-terminal", async () => {
    seedRouterFixture();
    const caller = router.createCaller({});
    installSteps(immediateSteps());
    const applied = await caller.residencyApplyProfile({
      node: "local",
      to: "code",
      dryRun: false,
      confirm: true,
    });
    expect(applied.outcome).toBe("stops-and-starts-ran");
    const operationId = applied.operationId ?? "";
    expect(operationId).not.toBe("");

    const dispatched = await dispatchCancel(caller, {
      arguments: { operationId },
      dryRun: true,
    });

    expect(dispatched.ok).toBe(false);
    expect(dispatched.error?.code).toBe("cancel_refused");
    expect(dispatched.error?.message.startsWith("residencyCancelOperation already-terminal:")).toBe(
      true,
    );
    const payload = dispatched.result as Record<string, unknown> | undefined;
    expect(payload?.["outcome"]).toBe("already-terminal");
    expect(payload?.["dryRun"]).toBe(true);
    expect(payload?.["recordedOutcome"]).toBe("succeeded");
    expect(readOperationOutcome(operationId)).toBe("succeeded");
  });
});
