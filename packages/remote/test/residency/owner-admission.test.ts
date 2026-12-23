import type { LocalEngineDispatch } from "@llamactl/core/residency/engine-forwarder";

import { inferenceContracts, inferenceRpc, openaiProxy } from "@llamactl/core";
import { AgentConfigSchema } from "@llamactl/core/config/agent-config";
import { writeModelHostState } from "@llamactl/core/engines/state";
import { resolveEnv } from "@llamactl/core/env";
import { installLocalEngineForwarder } from "@llamactl/core/residency/engine-forwarder";
import {
  createResidencyLeases,
  getResidencyLeaseRegistry,
  setResidencyLeaseRegistry,
} from "@llamactl/core/residency/leases";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { envForTemp, makeTempRuntime } from "../../../core/test/helpers.js";
import {
  createWorkerRpcHost,
  currentWorkerRpcHost,
  publishWorkerRpcHost,
} from "../../src/inference/procedures.js";
import { residencyApplyProfileRefusal } from "../../src/residency/apply-profile.js";
import {
  createInferenceHoldRecovery,
  evidenceForInferenceHoldGenerations,
} from "../../src/residency/inference-hold-recovery.js";
import {
  createDurableInferenceHolds,
  type InferenceHoldReceipt,
  type InferenceHolds,
} from "../../src/residency/inference-holds.js";
import { createOmlxOwnerFetch } from "../../src/residency/omlx-owner-http.js";
import { createOwnerAdmission } from "../../src/residency/owner-admission.js";
import { OwnerProfileCutoff } from "../../src/residency/owner-profile-cutoff.js";
import { openResidencyOperationStore } from "../../src/residency/store.js";
import { router } from "../../src/router.js";
import { startAgentServer } from "../../src/server/serve.js";

const group = (
  foreground: number,
  background: number,
): NonNullable<ReturnType<typeof AgentConfigSchema.parse>["executionAdmission"]>[number] => ({
  name: "metal",
  foregroundPorts: [foreground],
  backgroundPorts: [background],
  foregroundConcurrency: 2,
  maxQueued: 4,
  maxQueueWaitMs: 1000,
  starvationBoundMs: 1000,
  maxQueuedBytes: 65536,
  maxPerPrincipal: 4,
});

test("agent config preserves execution admission and rejects a port with competing claims", () => {
  const raw = {
    apiVersion: "llamactl/v1",
    kind: "AgentConfig",
    certPath: "cert",
    keyPath: "key",
    tokenHash: "a".repeat(64),
    fingerprint: "sha256:" + "a".repeat(64),
    executionAdmission: [group(18200, 18210)],
  };
  expect(AgentConfigSchema.parse(raw)).toMatchObject({
    executionAdmission: raw.executionAdmission,
  });
  expect(
    AgentConfigSchema.safeParse({
      ...raw,
      executionAdmission: [...raw.executionAdmission, { ...group(18220, 18200), name: "other" }],
    }).success,
  ).toBe(false);
  const automatic = { ...group(18220, 18230), autoUnfence: { idleReads: 3, intervalMs: 1000 } };
  expect(AgentConfigSchema.parse({ ...raw, executionAdmission: [automatic] })).toMatchObject({
    executionAdmission: [automatic],
  });
  expect(
    AgentConfigSchema.safeParse({
      ...raw,
      executionAdmission: [
        { ...group(18220, 18230), autoUnfence: { idleReads: 0, intervalMs: 1000 } },
      ],
    }).success,
  ).toBe(false);
});

type Deferred = ReturnType<typeof Promise.withResolvers<undefined>>;
type FixtureEngine = { server: ReturnType<typeof Bun.serve>; entered: Deferred; bodyEnd: Deferred };

function engine(calls: string[], lane: string, holdModel?: string): FixtureEngine {
  const entered = Promise.withResolvers<undefined>();
  const bodyEnd = Promise.withResolvers<undefined>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req): Promise<Response> {
      const { model } = (await req.json()) as { model: string };
      calls.push(lane + ":" + model);
      entered.resolve(undefined);
      const body = new ReadableStream<Uint8Array>({
        async start(controller): Promise<void> {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                id: "test",
                object: "chat.completion.chunk",
                created: 1,
                model,
                choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
              })}\n\n`,
            ),
          );
          if (holdModel === undefined || model === holdModel) await bodyEnd.promise;
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { server, entered, bodyEnd };
}

function chat(port: number, model: string, signal?: AbortSignal): Promise<Response> {
  const req = new Request("http://local/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: true, messages: [] }),
    ...(signal === undefined ? {} : { signal }),
  });
  return openaiProxy.proxyOpenAI(req, resolveEnv({ ...process.env, LLAMA_CPP_PORT: String(port) }));
}

const V1 = { major: 1, minor: 0 };
const RPC_CLAIMS = {
  serviceId: "worker-test",
  operations: [...inferenceRpc.InferenceRpcOperationSchema.options],
  deployments: ["deploy/worker/qwen"],
  models: [],
  tenants: ["test"],
  credentialScopeId: "test",
};

function submitWorkerChat(
  attemptId: string,
  claims = RPC_CLAIMS,
): ReturnType<ReturnType<typeof currentWorkerRpcHost>["submit"]> {
  const host = currentWorkerRpcHost();
  const catalog = host.catalog(claims);
  if (catalog.outcome !== "catalog") throw new Error("worker catalog not available");
  const deployment = catalog.deployments.find((d) => d.deploymentId === "deploy/worker/qwen");
  const epoch = deployment?.deploymentEpoch;
  if (deployment === undefined || typeof epoch !== "string") {
    throw new Error("foreground deployment epoch is missing");
  }
  const envelope = inferenceContracts.parseInferenceEnvelope({
    requestId: attemptId,
    attemptId,
    projectId: "test",
    operation: "generate",
    ingressProtocol: "openai-chat",
    publicModelId: "rpc",
    features: {
      operation: "generate",
      protocol: "openai-chat",
      stream: true,
      modalities: ["text"],
      tools: false,
      structuredOutput: false,
      session: false,
      cancellation: true,
    },
    stream: true,
    headerFingerprint: { allowlist: ["content-type"], fingerprint: "test" },
    deadline: Date.now() + 10_000,
    credentialScopeId: "test",
    tenantId: "test",
    nativeBody: { model: "rpc", stream: true, messages: [] },
  });
  return host.submit(claims, {
    version: V1,
    envelope,
    cancelId: attemptId,
    target: {
      deploymentId: deployment.deploymentId,
      expectedDeploymentEpoch: epoch,
      workerIncarnation: catalog.workerIncarnation,
      catalogGeneration: catalog.catalogGeneration,
    },
  });
}

async function* workerChat(
  attemptId: string,
): AsyncGenerator<inferenceRpc.InferenceRpcStreamFrameV1> {
  expect(submitWorkerChat(attemptId).outcome).toBe("accepted");
  yield* currentWorkerRpcHost().stream(RPC_CLAIMS, { attemptId }, new AbortController().signal);
}

test("worker RPC shares the HTTP queue and passes queued background work", async () => {
  const temp = makeTempRuntime();
  const calls: string[] = [];
  const fg = engine(calls, "fg");
  const bg = engine(calls, "bg");
  const env = envForTemp(temp);
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const options = {
    noAuth: true,
    tokenHash: "a".repeat(64),
    advertiseMdns: false,
    executionAdmission: [{ ...group(fg.server.port!, bg.server.port!), maxQueued: 2 }],
    workerRpc: {
      workerId: "worker",
      settings: (): { versions: (typeof V1)[]; serviceCredentials: [] } => ({
        versions: [V1],
        serviceCredentials: [],
      }),
    },
  };
  const agent = startAgentServer(options);
  try {
    writeModelHostState(
      {
        kind: "ModelHost",
        engine: "llamacpp",
        pid: process.pid,
        host: "127.0.0.1",
        port: fg.server.port!,
        modelAliases: ["rpc"],
        startedAt: "2026-11-27T15:00:00.000Z",
      },
      { name: "qwen" },
      resolveEnv(),
    );
    writeModelHostState(
      {
        kind: "ModelHost",
        engine: "llamacpp",
        pid: process.pid,
        host: "127.0.0.1",
        port: bg.server.port!,
        modelAliases: ["active", "queued"],
        startedAt: "2026-11-27T15:00:00.000Z",
      },
      { name: "granite" },
      resolveEnv(),
    );
    const active = await chat(bg.server.port!, "active");
    expect(active.status).toBe(200);
    const cancel = new AbortController();
    const queued = chat(bg.server.port!, "queued", cancel.signal);
    await Bun.sleep(20);
    const stream = workerChat("worker-1");
    const accepted = await stream.next();
    expect(accepted.value).toMatchObject({ frame: "event", event: { type: "accepted" } });
    const overflow = workerChat("worker-2");
    const first = await overflow.next();
    expect(first.value).toMatchObject({
      frame: "rejected",
      rejection: { code: "overloaded", retryAfterMs: 1000 },
    });
    await overflow.return(undefined);
    expect(currentWorkerRpcHost().status(RPC_CLAIMS, { attemptId: "worker-1" })).toMatchObject({
      state: "accepted",
    });
    const cancellation = currentWorkerRpcHost().cancel(RPC_CLAIMS, { attemptId: "worker-1" });
    expect(cancellation.outcome).toBe("cancelled");
    expect((await stream.next()).value).toMatchObject({
      frame: "event",
      event: { terminal: { outcome: "cancelled", started: false } },
    });
    await stream.return(undefined);
    expect(calls).toEqual(["bg:active"]);

    const successor = workerChat("worker-3");
    expect((await successor.next()).value).toMatchObject({
      frame: "event",
      event: { type: "accepted" },
    });
    const rpc = (async (): Promise<void> => {
      for await (const frame of successor) {
        if (frame.frame === "event" && frame.event.type === "terminal") {
          expect(frame.event.terminal.outcome).toBe("completed");
        }
      }
    })();
    expect(calls).toEqual(["bg:active"]);
    await active.body!.cancel();
    await Bun.sleep(30);
    expect(calls).toEqual(["bg:active"]);
    expect(getResidencyLeaseRegistry()?.active("granite")).toHaveLength(2);

    bg.bodyEnd.resolve(undefined);
    await fg.entered.promise;
    expect(calls).toEqual(["bg:active", "fg:rpc"]);
    fg.bodyEnd.resolve(undefined);
    await rpc;
    const bgResponse = await queued;
    expect(bgResponse.status).toBe(200);
    await bgResponse.text();
    expect(calls).toEqual(["bg:active", "fg:rpc", "bg:queued"]);
  } finally {
    fg.bodyEnd.resolve(undefined);
    bg.bodyEnd.resolve(undefined);
    await agent.stop();
    await fg.server.stop(true);
    await bg.server.stop(true);
    for (const [key, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    temp.cleanup();
  }
});

function dispatch(
  port: number,
  send: LocalEngineDispatch["send"],
  overrides: Partial<LocalEngineDispatch> = {},
): LocalEngineDispatch {
  return {
    target: `http://127.0.0.1:${String(port)}/v1/chat/completions`,
    deadlineMs: Date.now() + 5000,
    body: "{}",
    clientSignal: new AbortController().signal,
    principal: { bearer: null },
    send,
    ...overrides,
  };
}

type EventTargetPrototypeMethods = {
  addEventListener: EventTarget["addEventListener"];
  removeEventListener: EventTarget["removeEventListener"];
};

async function rejectionOf(promise: Promise<unknown> | undefined): Promise<unknown> {
  if (promise === undefined) throw new Error("expected a promise");
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected rejection");
}

// Patch AbortSignal.prototype itself and restore its own descriptors exactly:
// another test file may leave an own removeEventListener there, which would
// shadow a patch made on EventTarget.prototype.
async function withAbortListenerCount<T>(
  run: (activeListeners: () => number) => Promise<T>,
): Promise<T> {
  const target = AbortSignal.prototype as unknown as EventTargetPrototypeMethods;
  const addDescriptor = Object.getOwnPropertyDescriptor(target, "addEventListener");
  const removeDescriptor = Object.getOwnPropertyDescriptor(target, "removeEventListener");
  const originalAdd = target.addEventListener;
  const originalRemove = target.removeEventListener;
  let activeAbortListeners = 0;
  const add = function (
    this: EventTarget,
    type: string,
    listener: Parameters<typeof originalAdd>[1],
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (this instanceof AbortSignal && type === "abort") activeAbortListeners++;
    originalAdd.call(this, type, listener, options);
  };
  const remove = function (
    this: EventTarget,
    type: string,
    listener: Parameters<typeof originalAdd>[1],
    options?: boolean | EventListenerOptions,
  ): void {
    if (this instanceof AbortSignal && type === "abort") activeAbortListeners--;
    originalRemove.call(this, type, listener, options);
  };
  Object.defineProperty(target, "addEventListener", {
    value: add,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(target, "removeEventListener", {
    value: remove,
    writable: true,
    configurable: true,
  });
  const restore = (
    name: keyof EventTargetPrototypeMethods,
    descriptor: PropertyDescriptor | undefined,
  ): void => {
    if (descriptor === undefined) Reflect.deleteProperty(target, name);
    else Object.defineProperty(target, name, descriptor);
  };
  try {
    return await run(() => activeAbortListeners);
  } finally {
    restore("addEventListener", addDescriptor);
    restore("removeEventListener", removeDescriptor);
  }
}

test("settled dispatches dispose their composite abort listeners", async () => {
  const owner = createOwnerAdmission([group(18200, 18210)]);
  try {
    await withAbortListenerCount(async (activeListeners) => {
      for (let i = 0; i < 8; i++) {
        const response = await owner.forward(
          dispatch(18200, () => Promise.resolve(new Response(null, { status: 204 }))),
        );
        expect(response?.status).toBe(204);
      }
      expect(activeListeners()).toBe(0);
    });
  } finally {
    owner.stop();
  }
});

test.each(["validation", "acquire", "generation"])(
  "a pre-dial %s throw disposes listeners and releases admission resources",
  async (failure) => {
    const previous = getResidencyLeaseRegistry();
    const leases = createResidencyLeases();
    const calls: string[] = [];
    setResidencyLeaseRegistry({
      ...leases,
      acquire: (workload) => {
        calls.push("acquire");
        if (failure === "acquire") throw new Error("pre-dial verification failed");
        return leases.acquire(workload);
      },
    });
    const owner = createOwnerAdmission([{ ...group(18200, 18210), foregroundConcurrency: 1 }], {
      allowsManagedServing: () => {
        calls.push("validate");
        if (failure === "validation") throw new Error("pre-dial verification failed");
        return true;
      },
      readInferenceEngineGeneration: () => {
        calls.push("generation");
        if (failure === "generation") throw new Error("pre-dial verification failed");
        return undefined;
      },
    });
    try {
      await withAbortListenerCount(async (activeListeners) => {
        const baseline = activeListeners();
        let dials = 0;
        const rejection = await rejectionOf(
          owner.forward(
            dispatch(
              18200,
              () => {
                dials++;
                return Promise.resolve(new Response(null, { status: 204 }));
              },
              { workload: "granite" },
            ),
          ),
        );
        expect(rejection instanceof Error ? rejection.message : undefined).toBe(
          "pre-dial verification failed",
        );
        expect(calls).toEqual(
          failure === "validation"
            ? ["validate"]
            : failure === "acquire"
              ? ["validate", "acquire"]
              : ["validate", "acquire", "generation"],
        );
        expect(dials).toBe(0);
        expect(activeListeners()).toBe(baseline);
        expect(leases.active("granite")).toEqual([]);
        expect(owner.snapshot()).toMatchObject([{ queued: 0, executing: 0, fenced: false }]);
      });
    } finally {
      owner.stop();
      setResidencyLeaseRegistry(previous);
    }
  },
);

test("an aborted engine dial classifies the catch path with the abort reason", async () => {
  const owner = createOwnerAdmission([group(18200, 18210)]);
  try {
    const response = await owner.forward(
      dispatch(
        18200,
        (signal) =>
          new Promise<Response>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                reject(new Error("dial aborted"));
              },
              { once: true },
            );
          }),
        { deadlineMs: Date.now() + 20 },
      ),
    );
    expect(response?.status).toBe(503);
    expect(owner.snapshot()).toMatchObject([{ fenced: true, fenceReason: "deadline" }]);
  } finally {
    owner.stop();
  }
});

function heldResponse(): { response: Response; end: () => void; fail: () => void } {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller): void {
        output = controller;
        output.enqueue(new Uint8Array([65]));
      },
    }),
  );
  return {
    response,
    end: (): void => {
      output.close();
    },
    fail: (): void => {
      output.error(new Error("upstream disconnected"));
    },
  };
}

test("a broken engine stream fences the group before a queued request can dial", async () => {
  const gate = createOwnerAdmission([group(18200, 18210)]);
  const held = heldResponse();
  const first = await gate.forward(
    dispatch(18210, () => Promise.resolve(held.response), { workload: "granite" }),
  );
  expect(first?.status).toBe(200);
  let sent = false;
  const waiting = gate.forward(
    dispatch(18200, () => {
      sent = true;
      return Promise.resolve(Response.json({}));
    }),
  );
  expect(gate.snapshot()).toMatchObject([{ queued: 1, executing: 1, fenced: false }]);
  const drain = first!.text();
  const stderr: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderr.push(typeof chunk === "string" ? chunk : String(chunk));
    return true;
  };
  try {
    held.fail();
    expect(await drain.catch((error: unknown) => error)).toEqual(
      new Error("upstream disconnected"),
    );
  } finally {
    process.stderr.write = write;
  }
  const fenceLog = JSON.parse(stderr.join("")) as Record<string, unknown>;
  expect(fenceLog).toMatchObject({
    event: "execution_group_fence",
    group: "metal",
    workload: "granite",
    reason: "read_error",
    bytesReceived: 1,
  });
  expect(fenceLog["durationMs"]).toBeNumber();
  const refusal = await waiting;
  expect(refusal?.status).toBe(503);
  expect(await refusal!.json()).toMatchObject({ error: { code: "execution_group_fenced" } });
  expect(gate.snapshot()).toMatchObject([
    { queued: 0, executing: 0, fenced: true, fenceReason: "read_error", fenceWorkload: "granite" },
  ]);
  expect(sent).toBe(false);
  gate.stop();
});

test("a detached request keeps its residency lease until the engine finishes", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const gate = createOwnerAdmission([group(18200, 18210)]);
  try {
    const held = heldResponse();
    const reply = await gate.forward(
      dispatch(18210, () => Promise.resolve(held.response), {
        workload: "granite",
      }),
    );
    await reply?.body?.cancel();
    expect(leases.active("granite")).toHaveLength(1);
    const drain = leases.beginDrain("granite");
    expect(drain.ok).toBe(true);
    if (!drain.ok) throw new Error("fixture drain refused");
    const idle = leases.whenIdle(drain.token, { signal: AbortSignal.timeout(1000) });
    held.end();
    expect(await idle).toEqual({ idle: true });
    expect(leases.active("granite")).toHaveLength(0);
  } finally {
    gate.stop();
    setResidencyLeaseRegistry(previous);
  }
});

test.each([1, 2])(
  "an opted-in detached llama.cpp stream handles %i native slots",
  async (slots) => {
    const previous = getResidencyLeaseRegistry();
    const leases = createResidencyLeases();
    setResidencyLeaseRegistry(leases);
    const transportClosed = Promise.withResolvers<boolean>();
    const confirmed = Promise.withResolvers<boolean>();
    let slotProcessing = true;
    let engineBody!: ReadableStreamDefaultController<Uint8Array>;
    const transport = ((input: URL) => {
      expect(input.pathname).toBe("/slots");
      return Promise.resolve(
        Response.json(
          Array.from({ length: slots }, (_, id) => ({ id, is_processing: slotProcessing })),
        ),
      );
    }) as typeof fetch;
    const gate = createOwnerAdmission(
      [{ ...group(18200, 18210), foregroundConcurrency: 1, cancelDetachedLlamaCppStreams: true }],
      {
        selectEngineTransport: () => transport,
        inferenceHolds: {
          begin: () => ({
            holdId: "hold-detached-slots",
            confirmCompletion(): boolean {
              confirmed.resolve(true);
              return true;
            },
          }),
          state: () => "current",
        },
      },
    );
    try {
      const reply = await gate.forward(
        dispatch(
          18200,
          (signal) => {
            signal.addEventListener(
              "abort",
              () => {
                transportClosed.resolve(true);
              },
              { once: true },
            );
            return Promise.resolve(
              new Response(
                new ReadableStream<Uint8Array>({
                  start(controller): void {
                    engineBody = controller;
                    controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              ),
            );
          },
          {
            workload: "minimax",
            pretokenizedCompletion: true,
            stillOwnsTarget: () => true,
          },
        ),
      );
      const reader = reply!.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      await reader.cancel();
      expect(await Promise.race([transportClosed.promise, Bun.sleep(250).then(() => false)])).toBe(
        slots === 1,
      );
      expect(leases.active("minimax")).toHaveLength(1);
      expect(gate.snapshot()).toMatchObject([{ executing: 1, fenced: false }]);
      if (slots === 1) slotProcessing = false;
      else engineBody.close();
      expect(await Promise.race([confirmed.promise, Bun.sleep(1000).then(() => false)])).toBe(true);
      expect(leases.active("minimax")).toHaveLength(0);
      expect(gate.snapshot()).toMatchObject([{ executing: 0, fenced: false }]);
    } finally {
      gate.stop();
      setResidencyLeaseRegistry(previous);
    }
  },
);

test("an unconfirmed engine abort blocks unload through and after reader cancellation", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  let settlements = 0;
  const gate = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: {
      begin(): InferenceHoldReceipt {
        return {
          holdId: "hold-abort",
          confirmCompletion: (): boolean => {
            settlements++;
            return true;
          },
        };
      },
      state: (): "current" => "current",
    },
  });
  const engineAbort = new AbortController();
  const cancelStarted = Promise.withResolvers<undefined>();
  const cancelFinished = Promise.withResolvers<undefined>();
  const body = new ReadableStream<Uint8Array>({
    cancel(): Promise<undefined> {
      cancelStarted.resolve(undefined);
      return cancelFinished.promise;
    },
  });
  try {
    const response = await gate.forward(
      dispatch(18210, () => Promise.resolve(new Response(body)), {
        workload: "granite",
        engineSignal: engineAbort.signal,
      }),
    );
    expect(response?.status).toBe(200);
    const reading = response?.text().catch((error: unknown) => error);
    const drain = leases.beginDrain("granite");
    if (!drain.ok) throw new Error("fixture drain refused");
    expect(drain.active).toHaveLength(1);

    engineAbort.abort(new Error("engine deadline passed"));
    await cancelStarted.promise;
    expect(leases.commitUnload(drain.token)).toMatchObject({ ok: false, reason: "LeasesActive" });

    cancelFinished.resolve(undefined);
    expect(await reading).toEqual(new Error("engine deadline passed"));
    await Bun.sleep(0);
    expect(leases.commitUnload(drain.token)).toMatchObject({ ok: false, reason: "LeasesActive" });
    expect(gate.snapshot()).toMatchObject([
      { executing: 0, fenced: true, fenceReason: "engine_signal", fenceWorkload: "granite" },
    ]);
    expect(settlements).toBe(0);
  } finally {
    cancelFinished.resolve(undefined);
    gate.stop();
    setResidencyLeaseRegistry(previous);
  }
});

test("owner admission classifies a real dispatch deadline abort", async () => {
  const gate = createOwnerAdmission([group(18200, 18210)]);
  const held = heldResponse();
  try {
    const response = await gate.forward(
      dispatch(18210, () => Promise.resolve(held.response), {
        workload: "granite",
        deadlineMs: Date.now() + 20,
      }),
    );
    expect(response?.status).toBe(200);
    await response!.text().catch(() => undefined);
    for (let i = 0; i < 50 && gate.snapshot()[0]?.fenceReason === undefined; i++) {
      await Bun.sleep(1);
    }
    expect(gate.snapshot()).toMatchObject([
      { executing: 0, fenced: true, fenceReason: "deadline", fenceWorkload: "granite" },
    ]);
  } finally {
    gate.stop();
  }
});

test("owner admission classifies a group stop abort", async () => {
  const gate = createOwnerAdmission([group(18200, 18210)]);
  const held = heldResponse();
  const response = await gate.forward(
    dispatch(18210, () => Promise.resolve(held.response), { workload: "granite" }),
  );
  expect(response?.status).toBe(200);
  const reading = response!.text().catch(() => undefined);
  gate.stop();
  await reading;
  expect(gate.snapshot()).toMatchObject([
    { executing: 0, fenced: true, fenceReason: "stopping", fenceWorkload: "granite" },
  ]);
});

test("owner admission classifies a lease revocation abort", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const gate = createOwnerAdmission([group(18200, 18210)]);
  const held = heldResponse();
  try {
    const response = await gate.forward(
      dispatch(18210, () => Promise.resolve(held.response), { workload: "granite" }),
    );
    expect(response?.status).toBe(200);
    const reading = response!.text().catch(() => undefined);
    const drain = leases.beginDrain("granite");
    if (!drain.ok) throw new Error("fixture drain refused");
    expect(leases.commitUnload(drain.token, { force: true, reason: "test" })).toMatchObject({
      ok: true,
      revoked: ["granite#1"],
    });
    await reading;
    for (let i = 0; i < 50 && gate.snapshot()[0]?.fenceReason === undefined; i++) {
      await Bun.sleep(1);
    }
    expect(gate.snapshot()).toMatchObject([
      { executing: 0, fenced: true, fenceReason: "lease_revoked", fenceWorkload: "granite" },
    ]);
  } finally {
    gate.stop();
    setResidencyLeaseRegistry(previous);
  }
});

test("owner admission refuses before dialing when the durable inference hold cannot begin", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const starts: string[] = [];
  const gate = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: {
      begin(workload: string): undefined {
        starts.push(workload);
        return undefined;
      },
      state: () => "unknown",
    },
  });
  let dials = 0;
  try {
    const response = await gate.forward(
      dispatch(
        18210,
        () => {
          dials++;
          return Promise.resolve(new Response(null, { status: 204 }));
        },
        { workload: "granite" },
      ),
    );
    expect(response?.status).toBe(503);
    expect(starts).toEqual(["granite"]);
    expect(dials).toBe(0);
    expect(leases.active("granite")).toEqual([]);
  } finally {
    gate.stop();
    setResidencyLeaseRegistry(previous);
  }
});

test("owner admission settles a durable hold only when the engine outcome is confirmed", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const events: string[] = [];
  let canSettle = true;
  const gate = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: {
      begin(workload: string): InferenceHoldReceipt {
        events.push("hold:" + workload);
        return {
          holdId: "hold-settle",
          confirmCompletion: (): boolean => {
            events.push("settle");
            return canSettle;
          },
        };
      },
      state: (): "current" => "current",
    },
  });
  const send = (): Promise<Response> => {
    events.push("dial");
    return Promise.resolve(new Response(null, { status: 204 }));
  };
  try {
    const confirmed = await gate.forward(dispatch(18210, send, { workload: "granite" }));
    expect(confirmed?.status).toBe(204);
    expect(events).toEqual(["hold:granite", "dial", "settle"]);
    expect(leases.active("granite")).toHaveLength(0);

    canSettle = false;
    const verified = await gate.forward(dispatch(18210, send, { workload: "granite" }));
    expect(verified?.status).toBe(204);
    expect(events).toEqual(["hold:granite", "dial", "settle", "hold:granite", "dial", "settle"]);
    expect(leases.active("granite")).toHaveLength(1);
    expect(gate.snapshot()).toMatchObject([{ executing: 0, fenced: true }]);
  } finally {
    gate.stop();
    setResidencyLeaseRegistry(previous);
  }
});

test("owner admission rechecks target ownership after recording a durable hold", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  let ownsTarget = true;
  let settled = false;
  let dialed = false;
  const gate = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: {
      begin(): InferenceHoldReceipt {
        ownsTarget = false;
        return {
          holdId: "hold-ownership",
          confirmCompletion: (): boolean => {
            settled = true;
            return true;
          },
        };
      },
      state: (): "current" => "current",
    },
  });
  try {
    const response = await gate.forward(
      dispatch(
        18210,
        () => {
          dialed = true;
          return Promise.resolve(new Response(null, { status: 204 }));
        },
        { workload: "granite", stillOwnsTarget: () => ownsTarget },
      ),
    );
    expect(response?.status).toBe(503);
    expect(settled).toBe(true);
    expect(dialed).toBe(false);
    expect(leases.active("granite")).toHaveLength(0);
  } finally {
    gate.stop();
    setResidencyLeaseRegistry(previous);
  }
});

test("the owner bounds request bytes, queue deadlines and cancellable waiting", async () => {
  const gate = createOwnerAdmission([{ ...group(18200, 18210), maxQueuedBytes: 16 }]);
  const held = heldResponse();
  const send = (): Promise<Response> => Promise.resolve(held.response);
  const active = await gate.forward(dispatch(18210, send));
  let sent = false;
  const unexpected = (): Promise<Response> => {
    sent = true;
    return Promise.resolve(new Response(null, { status: 204 }));
  };
  try {
    const tooLarge = await gate.forward(dispatch(18200, unexpected, { body: "a".repeat(17) }));
    expect(tooLarge?.status).toBe(413);
    const deadline = await gate.forward(
      dispatch(18200, unexpected, { deadlineMs: Date.now() + 30 }),
    );
    expect(deadline?.status).toBe(504);
    const controller = new AbortController();
    const waiting = gate.forward(dispatch(18200, unexpected, { clientSignal: controller.signal }));
    expect(gate.snapshot()).toMatchObject([{ queued: 1, executing: 1 }]);
    controller.abort();
    expect((await waiting)?.status).toBe(499);
    expect(gate.snapshot()).toMatchObject([{ queued: 0, executing: 1 }]);
    expect(sent).toBe(false);
  } finally {
    held.end();
    await active?.text();
    gate.stop();
  }
});

test("the owner rechecks the adapter's actual body before using its reserved permit", async () => {
  const owner = createOwnerAdmission([{ ...group(18200, 18210), maxCompletionTokens: 4 }]);
  let sends = 0;
  const send = (): Promise<Response> => {
    sends += 1;
    return Promise.resolve(new Response(null, { status: 204 }));
  };
  const request = dispatch(18200, send, { body: '{"max_tokens":4}' });
  const ticket = owner.acquire(request);
  if (ticket === undefined || "refusal" in ticket) throw new Error("fixture admission refused");
  const permit = await ticket.pending;
  const result = await permit.send(send, '{"max_tokens":5}');
  expect(result.status).toBe(400);
  expect(await result.json()).toMatchObject({ error: { code: "ContextLimitExceeded" } });
  expect(sends).toBe(0);
  expect(owner.snapshot()[0]?.executing).toBe(0);
  owner.stop();
});

test("two interactive requests can execute together without admitting a third or Granite", async () => {
  const gate = createOwnerAdmission([{ ...group(18200, 18210), maxQueued: 2 }]);
  const one = heldResponse();
  const two = heldResponse();
  const a = await gate.forward(dispatch(18200, () => Promise.resolve(one.response)));
  const b = await gate.forward(dispatch(18200, () => Promise.resolve(two.response)));
  let backgroundDials = 0;
  const background = gate.forward(
    dispatch(18210, () => {
      backgroundDials++;
      return Promise.resolve(new Response(null, { status: 204 }));
    }),
  );
  const overflow = await gate.forward(dispatch(18210, () => Promise.resolve(new Response())));
  expect(overflow?.status).toBe(429);
  expect(overflow?.headers.get("retry-after")).toBe("1");
  const third = await gate.forward(
    dispatch(18200, () => Promise.resolve(new Response(null, { status: 204 })), {
      deadlineMs: Date.now() + 20,
    }),
  );
  expect(third?.status).toBe(504);
  expect(gate.snapshot()).toMatchObject([{ queued: 1, executing: 2 }]);
  one.end();
  await a?.text();
  expect(backgroundDials).toBe(0);
  two.end();
  await b?.text();
  expect((await background)?.status).toBe(204);
  expect(backgroundDials).toBe(1);
  gate.stop();
});

test("HTTP admission verifies ownership again after queueing", async () => {
  const gate = createOwnerAdmission([group(18200, 18210)]);
  const held = heldResponse();
  const active = await gate.forward(dispatch(18210, () => Promise.resolve(held.response)));
  let owned = true;
  let dials = 0;
  const pending = gate.forward(
    dispatch(
      18200,
      () => {
        dials++;
        return Promise.resolve(new Response(null, { status: 204 }));
      },
      { stillOwnsTarget: () => owned },
    ),
  );
  expect(gate.snapshot()).toMatchObject([{ queued: 1, executing: 1 }]);
  expect(gate.snapshot()[0]?.oldestQueuedWaitMs).toBeGreaterThanOrEqual(0);
  owned = false;
  held.end();
  await active?.text();
  const refusal = await pending;
  expect(refusal?.status).toBe(503);
  expect(await refusal?.json()).toMatchObject({ error: { code: "execution_target_changed" } });
  expect(dials).toBe(0);
  expect(gate.snapshot()).toMatchObject([{ queued: 0, executing: 0, fenced: false }]);
  expect(gate.snapshot()[0]?.oldestQueuedWaitMs).toBeUndefined();
  gate.stop();
});

test("a stopping owner refuses queued and new requests without another dial", async () => {
  const gate = createOwnerAdmission([group(18200, 18210)]);
  const held = heldResponse();
  const active = await gate.forward(dispatch(18210, () => Promise.resolve(held.response)));
  let sends = 0;
  const foreground = dispatch(18200, () => {
    sends++;
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  const queued = gate.forward(foreground);
  expect(gate.snapshot()).toMatchObject([{ queued: 1, executing: 1 }]);
  await active?.body?.cancel();
  gate.stop();
  expect((await queued)?.status).toBe(503);
  expect((await gate.forward(foreground))?.status).toBe(503);
  expect(sends).toBe(0);
});

test("the admitted Worker RPC stream uses its private engine transport", async () => {
  const temp = makeTempRuntime();
  const env = envForTemp(temp);
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const key = "fixture-private-rpc-key";
  const observed: (string | null)[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request): Response {
      const auth = request.headers.get("authorization");
      observed.push(auth);
      if (auth !== `Bearer ${key}`) return new Response(null, { status: 401 });
      return new Response(
        'data: {"id":"rpc","model":"rpc","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const endpoint = { host: server.url.hostname, port: Number(server.url.port) };
  const transport = createOmlxOwnerFetch(endpoint, { inferenceKey: key });
  const agent = startAgentServer({
    tokenHash: "a".repeat(64),
    advertiseMdns: false,
    executionAdmission: [group(endpoint.port, 18210)],
    selectManagedEngineTransport: (target, workload): typeof fetch | null =>
      workload === "qwen" && target === new URL("/v1/chat/completions", server.url).href
        ? transport
        : null,
    workerRpc: {
      workerId: "worker",
      settings: (): { versions: (typeof V1)[]; serviceCredentials: [] } => ({
        versions: [V1],
        serviceCredentials: [],
      }),
    },
  });
  try {
    writeModelHostState(
      {
        ...endpoint,
        kind: "ModelHost",
        engine: "omlx",
        pid: process.pid,
        modelAliases: ["rpc"],
        startedAt: new Date().toISOString(),
      },
      { name: "qwen" },
      resolveEnv(),
    );
    const frames = [];
    for await (const frame of workerChat("private-rpc-1")) frames.push(frame);
    expect(observed).toEqual([`Bearer ${key}`]);
    expect(frames.findLast((frame) => frame.frame === "event")).toMatchObject({
      frame: "event",
      event: { terminal: { outcome: "completed" } },
    });
  } finally {
    await agent.stop();
    for (const [name, prior] of saved) {
      if (prior === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = prior;
    }
    temp.cleanup();
  }
});

test("a private transport selected after client cancellation never reaches the dial", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const controller = new AbortController();
  let sends = 0;
  let settlements = 0;
  const gate = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: {
      begin(): InferenceHoldReceipt {
        return {
          holdId: "hold-private-transport",
          confirmCompletion(): boolean {
            settlements++;
            return true;
          },
        };
      },
      state: (): "current" => "current",
    },
    selectEngineTransport(): typeof fetch {
      controller.abort();
      return fetch;
    },
  });
  try {
    const reply = await gate.forward(
      dispatch(
        18200,
        () => {
          sends++;
          return Promise.resolve(new Response(null, { status: 204 }));
        },
        {
          clientSignal: controller.signal,
          workload: "private",
        },
      ),
    );
    expect({ status: reply?.status, sends, settlements }).toEqual({
      status: 499,
      sends: 0,
      settlements: 1,
    });
    expect(leases.active("private")).toHaveLength(0);
  } finally {
    gate.stop();
    setResidencyLeaseRegistry(previous);
  }
});

test("a private engine selector never falls back outside the configured execution groups", async () => {
  const gate = createOwnerAdmission([group(18200, 18210)], {
    selectEngineTransport: (): typeof fetch => fetch,
  });
  let dials = 0;
  try {
    const reply = await gate.forward(
      dispatch(18211, () => {
        dials++;
        return Promise.resolve(new Response(null, { status: 204 }));
      }),
    );
    expect({ status: reply?.status, dials }).toEqual({ status: 503, dials: 0 });
    expect(await reply?.json()).toMatchObject({
      error: { code: "managed_execution_target_unconfigured" },
    });
  } finally {
    gate.stop();
  }
});

test("an agent refuses a private selector without configured execution admission", async () => {
  let running: ReturnType<typeof startAgentServer> | undefined;
  try {
    expect(() => {
      running = startAgentServer({
        bindHost: "127.0.0.1",
        port: 0,
        tokenHash: "a".repeat(64),
        advertiseMdns: false,
        selectManagedEngineTransport: (): typeof fetch => fetch,
      });
    }).toThrow("ManagedEngineTransportAdmissionRequired");
  } finally {
    await running?.stop();
  }
});

type LateRecoveryRef = { current?: ReturnType<typeof createInferenceHoldRecovery> };

type RecoveryTestHolds = {
  begin(workload: string): InferenceHoldReceipt | undefined;
  state(workload: string): "clear" | "current" | "prior" | "unknown";
  recordedGenerations(workload: string): { pid: number; birthId: string }[] | undefined;
  resolvePrior(
    workload: string,
    reason: string,
  ): { deleted: number; auditSeq: number; deletedHoldIds: string[] } | undefined;
  allClear(): boolean;
  resolveCalls: [string, string][];
};

function recoveryHolds(): RecoveryTestHolds {
  const calls: [string, string][] = [];
  return {
    resolveCalls: calls,
    begin: () => ({ holdId: "hold-recovery", confirmCompletion: () => false }),
    state: () => "prior",
    recordedGenerations: () => [{ pid: 4242, birthId: "darwin:1:0" }],
    resolvePrior(
      workload,
      reason,
    ): { deleted: number; auditSeq: number; deletedHoldIds: string[] } | undefined {
      calls.push([workload, reason]);
      return { deleted: 1, auditSeq: 7, deletedHoldIds: ["hold-recovery"] };
    },
    allClear: () => true,
  };
}

function durableHoldsFixture(): {
  path: string;
  holds: InferenceHolds;
  cleanup: () => void;
} {
  const directory = mkdtempSync(join(tmpdir(), "llamactl-owner-inference-holds-"));
  const path = join(directory, "transition.db");
  openResidencyOperationStore({ path }).close();
  return {
    path,
    holds: createDurableInferenceHolds({ path, verifyJournal: () => undefined }),
    cleanup: (): void => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function fenceOwner(
  owner: ReturnType<typeof createOwnerAdmission>,
  port = 18200,
): Promise<void> {
  const response = await owner.forward(
    dispatch(
      port,
      () => {
        throw new Error("dial failed");
      },
      { workload: "granite" },
    ),
  );
  expect(response?.status).toBe(503);
  expect(owner.snapshot()).toMatchObject([{ fenced: true, executing: 0 }]);
}

test("an endpoint port override names the llama.cpp slot verifier", async () => {
  const holds = recoveryHolds();
  const owner = createOwnerAdmission([group(18200, 18210)]);
  let observedEngine: string | undefined;
  const recovery = createInferenceHoldRecovery(
    holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: (_read, endpoint) => {
        observedEngine = endpoint.engine;
        return Promise.resolve([{ id: 0, isProcessing: false }]);
      },
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner);
    const resolved = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolved).toMatchObject({ ok: true, outcome: "resolved" });
    expect(observedEngine).toBe("llamacpp");
  } finally {
    owner.stop();
  }
});

test("generation evidence reports a serving pid change as changed even when the old process is alive", () => {
  const recorded = { pid: 4242, birthId: "darwin:1:0" };
  expect(evidenceForInferenceHoldGenerations([recorded], 5151, () => "alive")).toBe("changed");
  expect(evidenceForInferenceHoldGenerations([recorded], 4242, () => "alive")).toBe("unchanged");
  expect(evidenceForInferenceHoldGenerations([recorded], 5151, () => "dead")).toBe("gone");
  expect(evidenceForInferenceHoldGenerations([recorded], 4242, () => "unknown")).toBe("changed");
});

test("the agent procedure delegates confirmed hold resolution to the installed recovery", async () => {
  const calls: unknown[] = [];
  const payload = {
    ok: true,
    outcome: "resolved" as const,
    workload: "granite",
    holdsDeleted: 1,
    auditSeq: 7,
    fenceCleared: true,
  };
  const recovery = {
    resolve: (input: unknown): Promise<typeof payload> => {
      calls.push(input);
      return Promise.resolve(payload);
    },
    preview: (): Promise<never> => Promise.reject(new Error("resolve must not preview")),
    verify: (): Promise<boolean> => Promise.resolve(false),
    handleFenced: (): void => undefined,
  };
  const caller = router.createCaller({ inferenceHoldRecovery: recovery });
  const resolved = await caller.residencyResolveInferenceHold({
    workload: "granite",
    reason: "operator verified idle",
    confirm: true,
  });
  expect(resolved).toBe(payload);
  expect(calls).toEqual([{ workload: "granite", reason: "operator verified idle" }]);
  const missingRecovery = await rejectionOf(
    router.createCaller({}).residencyResolveInferenceHold({
      workload: "granite",
      reason: "operator verified idle",
      confirm: true,
    }),
  );
  expect(missingRecovery instanceof Error ? missingRecovery.message : undefined).toBe(
    "ManagedInferenceHoldRecoveryUnavailable",
  );
});

test("verified idle slots resolve a prior inference hold and unfence the group", async () => {
  const holds = recoveryHolds();
  const owner = createOwnerAdmission([group(18200, 18210)]);
  let reads = 0;
  const recovery = createInferenceHoldRecovery(
    holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: () => {
        reads++;
        return Promise.resolve([{ id: 0, isProcessing: false }]);
      },
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner);
    const resolved = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolved).toMatchObject({
      ok: true,
      outcome: "resolved",
      workload: "granite",
      holdsDeleted: 1,
      auditSeq: 7,
      fenceCleared: true,
      verification: { idleReads: 3, engineGeneration: "unchanged" },
    });
    expect(reads).toBe(3);
    expect(holds.resolveCalls).toEqual([["granite", "operator verified idle"]]);
    expect(owner.snapshot()).toMatchObject([{ fenced: false }]);
  } finally {
    owner.stop();
  }
});

test("manual resolution deletes a settled current-incarnation hold and clears its fence", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const fixture = durableHoldsFixture();
  const generation = { pid: 4242, birthId: "darwin:1:0", startTimeMs: 1_700_000_000_000 };
  const owner = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: fixture.holds,
    readInferenceEngineGeneration: (workload) => (workload === "granite" ? generation : undefined),
  });
  const recovery = createInferenceHoldRecovery(
    fixture.holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: () => Promise.resolve([{ id: 0, isProcessing: false }]),
      sleep: () => Promise.resolve(),
    },
  );
  try {
    const held = heldResponse();
    const response = await owner.forward(
      dispatch(18200, () => Promise.resolve(held.response), {
        workload: "granite",
        deadlineMs: Date.now() + 20,
      }),
    );
    expect(response?.status).toBe(200);
    await response!.text().catch(() => undefined);
    for (let i = 0; i < 50 && owner.snapshot()[0]?.fenced !== true; i++) await Bun.sleep(1);
    expect(owner.snapshot()).toMatchObject([
      { executing: 0, fenced: true, fenceReason: "deadline", fenceWorkload: "granite" },
    ]);
    expect(fixture.holds.state("granite")).toBe("current");

    const resolved = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolved).toMatchObject({
      ok: true,
      outcome: "resolved",
      holdsDeleted: 1,
      fenceCleared: true,
      verification: { idleReads: 3, engineGeneration: "unchanged" },
    });
    expect(fixture.holds.state("granite")).toBe("clear");
    expect(owner.snapshot()).toMatchObject([{ fenced: false }]);

    const db = new Database(fixture.path, { readonly: true });
    try {
      const audit = db
        .query<
          { detail: string | null },
          []
        >("SELECT detail FROM inference_hold_audit ORDER BY seq DESC LIMIT 1")
        .get();
      expect(audit?.detail).toBeString();
      const detail = JSON.parse(audit!.detail!) as {
        deletedRows: Record<string, unknown>[];
        verification: Record<string, unknown>;
      };
      expect(detail.verification).toEqual({ engineGeneration: "unchanged", idleReads: 3 });
      expect(detail.deletedRows).toHaveLength(1);
      expect(detail.deletedRows[0]).toMatchObject({
        engine_pid: 4242,
        birth_id: "darwin:1:0",
        start_time: 1_700_000_000_000,
      });
      expect(detail.deletedRows[0]?.["hold_id"]).toBeString();
      expect(detail.deletedRows[0]?.["incarnation"]).toBeString();
    } finally {
      db.close();
    }
  } finally {
    owner.stop();
    fixture.cleanup();
    setResidencyLeaseRegistry(previous);
  }
});

test("manual resolution releases and prunes exactly the settled holds it deletes", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const fixture = durableHoldsFixture();
  const owner = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: fixture.holds,
  });
  const recovery = createInferenceHoldRecovery(
    fixture.holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: () => Promise.resolve([{ id: 0, isProcessing: false }]),
      sleep: () => Promise.resolve(),
    },
  );
  try {
    const firstEngine = heldResponse();
    const secondEngine = heldResponse();
    const first = await owner.forward(
      dispatch(18200, () => Promise.resolve(firstEngine.response), { workload: "granite" }),
    );
    const second = await owner.forward(
      dispatch(18200, () => Promise.resolve(secondEngine.response), { workload: "kapitsa" }),
    );
    expect(first?.status).toBe(200);
    expect(second?.status).toBe(200);
    const firstRead = first!.text().catch(() => undefined);
    const secondRead = second!.text().catch(() => undefined);
    firstEngine.fail();
    secondEngine.fail();
    await Promise.all([firstRead, secondRead]);
    for (let i = 0; i < 50 && owner.snapshot()[0]?.fenced !== true; i++) await Bun.sleep(1);
    expect(fixture.holds.state("granite")).toBe("current");
    expect(fixture.holds.state("kapitsa")).toBe("current");
    expect(leases.active("granite")).toHaveLength(1);
    expect(leases.active("kapitsa")).toHaveLength(1);
    expect(owner.recoverySnapshot()[0]?.settledHolds).toHaveLength(2);

    const resolvedGranite = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolvedGranite).toMatchObject({
      ok: false,
      outcome: "not_cleared",
      holdsDeleted: 1,
      fenceCleared: false,
    });
    expect(fixture.holds.state("granite")).toBe("clear");
    expect(fixture.holds.state("kapitsa")).toBe("current");
    expect(leases.active("granite")).toHaveLength(0);
    expect(leases.active("kapitsa")).toHaveLength(1);
    const settledHolds = owner.recoverySnapshot()[0]?.settledHolds;
    const kapitsaHoldId = settledHolds?.[0]?.holdId;
    if (typeof kapitsaHoldId !== "string") throw new Error("expected a settled kapitsa hold id");
    expect(settledHolds).toEqual([{ workload: "kapitsa", holdId: kapitsaHoldId }]);
    const drain = leases.beginDrain("granite");
    expect(drain).toMatchObject({ ok: true });
    if (drain.ok) expect(leases.commitUnload(drain.token)).toEqual({ ok: true, revoked: [] });

    const resolvedKapitsa = await recovery.resolve({
      workload: "kapitsa",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolvedKapitsa).toMatchObject({ ok: true, outcome: "resolved", fenceCleared: true });
    expect(leases.active("kapitsa")).toHaveLength(0);
    expect(owner.recoverySnapshot()[0]?.settledHolds).toEqual([]);
    expect(owner.snapshot()).toMatchObject([{ fenced: false }]);
  } finally {
    owner.stop();
    fixture.cleanup();
    setResidencyLeaseRegistry(previous);
  }
});

test.each(["verify", "automatic"])(
  "a fence cleared before resolution preserves the settled hold for %s",
  async (mode) => {
    const previous = getResidencyLeaseRegistry();
    const leases = createResidencyLeases();
    setResidencyLeaseRegistry(leases);
    const fixture = durableHoldsFixture();
    const fencedWorkloads: (string | undefined)[] = [];
    const recoveryRef: LateRecoveryRef = {};
    const owner = createOwnerAdmission(
      [
        {
          ...group(18200, 18210),
          ...(mode === "automatic" ? { autoUnfence: { idleReads: 1, intervalMs: 1 } } : {}),
        },
      ],
      {
        inferenceHolds: fixture.holds,
        onFenced: (groupName, workload) => {
          fencedWorkloads.push(workload);
          recoveryRef.current?.handleFenced(groupName, workload);
        },
      },
    );
    const recovery = createInferenceHoldRecovery(
      fixture.holds,
      owner,
      {
        inspectInferenceHoldGeneration: () => "unchanged",
        readManagedEndpoint: () => ({ host: "127.0.0.1", port: 18200, engine: "llamacpp" }),
      },
      {
        readSlots: () => Promise.resolve([{ id: 0, isProcessing: false }]),
        sleep: () => Promise.resolve(),
      },
    );
    recoveryRef.current = recovery;
    try {
      const held = heldResponse();
      const response = await owner.forward(
        dispatch(18200, () => Promise.resolve(held.response), { workload: "granite" }),
      );
      expect(response?.status).toBe(200);
      const reading = response!.text().catch(() => undefined);
      held.fail();
      await reading;
      for (let i = 0; i < 50 && owner.recoverySnapshot()[0]?.settledHolds.length !== 1; i++) {
        await Bun.sleep(1);
      }
      expect(fencedWorkloads).toEqual(["granite"]);
      expect(owner.recoverySnapshot()[0]?.settledHolds).toHaveLength(1);

      if (mode === "verify") {
        expect(owner.snapshot()[0]?.fenced).toBe(true);
        expect(await recovery.verify({ workload: "granite", endpointPort: 18200 })).toBe(true);
      } else {
        for (let i = 0; i < 50 && owner.snapshot()[0]?.fenced === true; i++) await Bun.sleep(1);
      }
      expect(owner.snapshot()[0]?.fenced).toBe(false);
      expect(owner.recoverySnapshot()[0]?.settledHolds).toHaveLength(1);
      expect(leases.active("granite")).toHaveLength(1);

      const resolved = await recovery.resolve({
        workload: "granite",
        reason: "operator verified idle",
        endpointPort: 18200,
      });
      expect(resolved).toMatchObject({ ok: true, outcome: "resolved", holdsDeleted: 1 });
      expect(fixture.holds.state("granite")).toBe("clear");
      expect(leases.active("granite")).toHaveLength(0);
      expect(owner.recoverySnapshot()[0]?.settledHolds).toEqual([]);

      const drain = leases.beginDrain("granite");
      expect(drain.ok).toBe(true);
      if (!drain.ok) throw new Error("fixture drain refused");
      expect(leases.commitUnload(drain.token)).toEqual({ ok: true, revoked: [] });
    } finally {
      owner.stop();
      fixture.cleanup();
      setResidencyLeaseRegistry(previous);
    }
  },
);

test("manual resolution refuses while the current hold execution is in flight", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const fixture = durableHoldsFixture();
  const owner = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: fixture.holds,
  });
  const recovery = createInferenceHoldRecovery(
    fixture.holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: () => Promise.resolve([{ id: 0, isProcessing: false }]),
      sleep: () => Promise.resolve(),
    },
  );
  try {
    const held = heldResponse();
    const response = await owner.forward(
      dispatch(18200, () => Promise.resolve(held.response), { workload: "granite" }),
    );
    expect(response?.status).toBe(200);
    expect(fixture.holds.state("granite")).toBe("current");

    const resolved = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolved).toMatchObject({
      ok: false,
      outcome: "refused",
      refusal: { reason: "execution_in_flight" },
    });
    expect(fixture.holds.state("granite")).toBe("current");

    held.end();
    await response!.text();
    for (let i = 0; i < 50 && fixture.holds.state("granite") !== "clear"; i++) {
      await Bun.sleep(1);
    }
    expect(fixture.holds.state("granite")).toBe("clear");
  } finally {
    owner.stop();
    fixture.cleanup();
    setResidencyLeaseRegistry(previous);
  }
});

test("manual resolution reports not_cleared when another hold keeps the group fenced", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const fixture = durableHoldsFixture();
  const owner = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: fixture.holds,
  });
  const recovery = createInferenceHoldRecovery(
    fixture.holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: () => Promise.resolve([{ id: 0, isProcessing: false }]),
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner);
    expect(fixture.holds.state("granite")).toBe("current");
    expect(fixture.holds.begin("kapitsa", "metal")).toBeDefined();

    const resolved = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolved).toMatchObject({
      ok: false,
      outcome: "not_cleared",
      holdsDeleted: 1,
      fenceCleared: false,
    });
    expect(fixture.holds.state("granite")).toBe("clear");
    expect(fixture.holds.state("kapitsa")).toBe("current");
    expect(owner.snapshot()).toMatchObject([{ fenced: true }]);
  } finally {
    owner.stop();
    fixture.cleanup();
    setResidencyLeaseRegistry(previous);
  }
});

test("inference-hold recovery refuses while any engine slot is processing", async () => {
  const holds = recoveryHolds();
  const owner = createOwnerAdmission([group(18200, 18210)]);
  let reads = 0;
  const recovery = createInferenceHoldRecovery(
    holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: () => {
        reads++;
        return Promise.resolve([
          { id: 0, isProcessing: false },
          { id: 1, isProcessing: true },
        ]);
      },
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner);
    const resolved = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolved).toMatchObject({
      ok: false,
      outcome: "refused",
      refusal: { reason: "slot_processing" },
      verification: {
        observedSlots: [
          { id: 0, isProcessing: false },
          { id: 1, isProcessing: true },
        ],
      },
    });
    expect(reads).toBe(1);
    expect(holds.resolveCalls).toEqual([]);
    expect(owner.snapshot()).toMatchObject([{ fenced: true }]);
  } finally {
    owner.stop();
  }
});

test("inference-hold recovery refuses when the engine process generation changed", async () => {
  const holds = recoveryHolds();
  const owner = createOwnerAdmission([group(18200, 18210)]);
  let reads = 0;
  let recorded: unknown;
  const recovery = createInferenceHoldRecovery(
    holds,
    owner,
    {
      inspectInferenceHoldGeneration: (_workload, generations) => {
        recorded = generations;
        const current = { pid: 5151, birthId: "darwin:2:0" };
        return generations?.length === 1 &&
          generations[0]?.pid === current.pid &&
          generations[0].birthId === current.birthId
          ? "unchanged"
          : "changed";
      },
    },
    {
      readSlots: () => {
        reads++;
        return Promise.resolve([{ id: 0, isProcessing: false }]);
      },
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner);
    const resolved = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolved).toMatchObject({
      ok: false,
      outcome: "refused",
      refusal: { reason: "engine_generation_changed" },
    });
    expect(recorded).toEqual([{ pid: 4242, birthId: "darwin:1:0" }]);
    expect(reads).toBe(0);
    expect(holds.resolveCalls).toEqual([]);
    expect(owner.snapshot()).toMatchObject([{ fenced: true }]);
  } finally {
    owner.stop();
  }
});

test("inference-hold recovery refuses while the workload is in flight", async () => {
  const holds = recoveryHolds();
  const owner = createOwnerAdmission([group(18200, 18210)]);
  const held = heldResponse();
  const recovery = createInferenceHoldRecovery(
    holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: () => Promise.resolve([{ id: 0, isProcessing: false }]),
      sleep: () => Promise.resolve(),
    },
  );
  try {
    const active = await owner.forward(
      dispatch(18200, () => Promise.resolve(held.response), { workload: "granite" }),
    );
    expect(active?.status).toBe(200);
    const resolved = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolved).toMatchObject({
      ok: false,
      outcome: "refused",
      refusal: { reason: "execution_in_flight" },
    });
    expect(holds.resolveCalls).toEqual([]);
    held.end();
    await active?.text();
  } finally {
    owner.stop();
  }
});

test("an opted-in group automatically unfences after consecutive verified idle reads", async () => {
  const holds = recoveryHolds();
  const recoveryRef: LateRecoveryRef = {};
  const owner = createOwnerAdmission(
    [{ ...group(18200, 18210), autoUnfence: { idleReads: 3, intervalMs: 1 } }],
    {
      onFenced: (groupName, workload) => {
        recoveryRef.current?.handleFenced(groupName, workload);
      },
    },
  );
  let reads = 0;
  recoveryRef.current = createInferenceHoldRecovery(
    holds,
    owner,
    {
      inspectInferenceHoldGeneration: () => "unchanged",
      readManagedEndpoint: () => ({ host: "127.0.0.1", port: 18200, engine: "llamacpp" }),
    },
    {
      readSlots: () => {
        reads++;
        return Promise.resolve([{ id: 0, isProcessing: false }]);
      },
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner);
    for (let i = 0; i < 20 && owner.snapshot()[0]?.fenced === true; i++) await Bun.sleep(1);
    expect(reads).toBe(3);
    expect(owner.snapshot()).toMatchObject([{ fenced: false }]);
    expect(holds.resolveCalls).toEqual([]);
  } finally {
    owner.stop();
  }
});

test("automatic unfence verifies every workload implicated in the group fence", async () => {
  const holds = recoveryHolds();
  const recoveryRef: LateRecoveryRef = {};
  const owner = createOwnerAdmission(
    [{ ...group(18200, 18210), autoUnfence: { idleReads: 1, intervalMs: 1 } }],
    {
      onFenced: (groupName, workload) => {
        recoveryRef.current?.handleFenced(groupName, workload);
      },
    },
  );
  const verified = new Set<string>();
  recoveryRef.current = createInferenceHoldRecovery(
    holds,
    owner,
    {
      inspectInferenceHoldGeneration: (workload) => {
        verified.add(workload);
        return "unchanged";
      },
      readManagedEndpoint: () => ({ host: "127.0.0.1", port: 18200, engine: "llamacpp" }),
    },
    {
      readSlots: () => Promise.resolve([{ id: 0, isProcessing: false }]),
      sleep: () => Promise.resolve(),
    },
  );
  try {
    const firstEngine = heldResponse();
    const secondEngine = heldResponse();
    const first = await owner.forward(
      dispatch(18200, () => Promise.resolve(firstEngine.response), { workload: "granite" }),
    );
    const second = await owner.forward(
      dispatch(18200, () => Promise.resolve(secondEngine.response), { workload: "kapitsa" }),
    );
    expect(first?.status).toBe(200);
    expect(second?.status).toBe(200);
    const firstDrain = first!.text().catch(() => undefined);
    const secondDrain = second!.text().catch(() => undefined);
    firstEngine.fail();
    secondEngine.fail();
    await Promise.all([firstDrain, secondDrain]);
    for (let i = 0; i < 20 && owner.snapshot()[0]?.fenced === true; i++) await Bun.sleep(1);
    expect(owner.snapshot()).toMatchObject([{ fenced: false }]);
    expect([...verified].sort()).toEqual(["granite", "kapitsa"]);
  } finally {
    owner.stop();
  }
});

test("automatic unfence leaves an engine without verifiable slot state fenced", async () => {
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  const port = listener.port!;
  const holds = recoveryHolds();
  const recoveryRef: LateRecoveryRef = {};
  const owner = createOwnerAdmission(
    [{ ...group(port, port + 1), autoUnfence: { idleReads: 1, intervalMs: 1 } }],
    {
      onFenced: (groupName, workload) => {
        recoveryRef.current?.handleFenced(groupName, workload);
      },
    },
  );
  let slotReads = 0;
  recoveryRef.current = createInferenceHoldRecovery(
    holds,
    owner,
    {
      inspectInferenceHoldGeneration: () => "unchanged",
      readManagedEndpoint: () => ({ host: "127.0.0.1", port, engine: "omlx" }),
    },
    {
      readSlots: () => {
        slotReads++;
        return Promise.resolve([{ id: 0, isProcessing: false }]);
      },
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner, port);
    await Bun.sleep(20);
    expect(owner.snapshot()).toMatchObject([{ fenced: true }]);
    expect(slotReads).toBe(0);
    expect(holds.resolveCalls).toEqual([]);
  } finally {
    owner.stop();
    await listener.stop(true);
  }
});

test("inference-hold recovery refuses an engine without verifiable slot state", async () => {
  const holds = recoveryHolds();
  const owner = createOwnerAdmission([group(18200, 18210)]);
  let slotReads = 0;
  const recovery = createInferenceHoldRecovery(
    holds,
    owner,
    {
      inspectInferenceHoldGeneration: () => "unchanged",
      readManagedEndpoint: () => ({ host: "127.0.0.1", port: 18200, engine: "omlx" }),
    },
    {
      readSlots: () => {
        slotReads++;
        return Promise.resolve([{ id: 0, isProcessing: false }]);
      },
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner);
    const resolved = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
    });
    expect(resolved).toMatchObject({
      ok: false,
      outcome: "refused",
      fenceCleared: false,
      refusal: { reason: "idle_unverifiable" },
    });
    expect(slotReads).toBe(0);
    expect(holds.resolveCalls).toEqual([]);
    expect(owner.snapshot()).toMatchObject([{ fenced: true }]);
  } finally {
    owner.stop();
  }
});

test("inference-hold recovery refuses a workload whose engine port no group serves", async () => {
  const holds = recoveryHolds();
  const owner = createOwnerAdmission([group(18200, 18210)]);
  let reads = 0;
  const recovery = createInferenceHoldRecovery(
    holds,
    owner,
    {
      inspectInferenceHoldGeneration: () => "unchanged",
      readManagedEndpoint: () => ({ host: "127.0.0.1", port: 18300, engine: "llamacpp" }),
    },
    {
      readSlots: () => {
        reads++;
        return Promise.resolve([{ id: 0, isProcessing: false }]);
      },
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner);
    const resolved = await recovery.resolve({
      workload: "unrelated",
      reason: "operator verified idle",
    });
    expect(resolved).toMatchObject({
      ok: false,
      outcome: "refused",
      refusal: { reason: "verification_failed" },
    });
    expect(await recovery.verify({ workload: "unrelated" })).toBe(false);
    expect(reads).toBe(0);
    expect(holds.resolveCalls).toEqual([]);
    expect(owner.snapshot()).toMatchObject([{ fenced: true }]);
  } finally {
    owner.stop();
  }
});

test("a resolution preview verifies like resolve and deletes, releases and unfences nothing", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const fixture = durableHoldsFixture();
  const owner = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: fixture.holds,
  });
  let reads = 0;
  const recovery = createInferenceHoldRecovery(
    fixture.holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: () => {
        reads++;
        return Promise.resolve([{ id: 0, isProcessing: false }]);
      },
      sleep: () => Promise.resolve(),
    },
  );
  try {
    const held = heldResponse();
    const response = await owner.forward(
      dispatch(18200, () => Promise.resolve(held.response), { workload: "granite" }),
    );
    expect(response?.status).toBe(200);
    const reading = response!.text().catch(() => undefined);
    held.fail();
    await reading;
    for (let i = 0; i < 50 && owner.recoverySnapshot()[0]?.settledHolds.length !== 1; i++) {
      await Bun.sleep(1);
    }
    const holdId = owner.recoverySnapshot()[0]?.settledHolds[0]?.holdId;
    if (typeof holdId !== "string") throw new Error("expected a settled granite hold id");

    const preview = await recovery.preview({ workload: "granite", endpointPort: 18200 });
    expect(preview).toEqual({
      ok: true,
      outcome: "would_resolve",
      workload: "granite",
      group: "metal",
      wouldDeleteHoldIds: [holdId],
      wouldClearFence: true,
      verification: { idleReads: 3, engineGeneration: "unchanged" },
    });
    expect(reads).toBe(3);
    expect(fixture.holds.state("granite")).toBe("current");
    expect(leases.active("granite")).toHaveLength(1);
    expect(owner.recoverySnapshot()[0]?.settledHolds).toEqual([{ workload: "granite", holdId }]);
    expect(owner.snapshot()).toMatchObject([{ fenced: true }]);
    const db = new Database(fixture.path, { readonly: true });
    try {
      const auditTable = db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inference_hold_audit'")
        .get();
      if (auditTable !== null) {
        expect(db.query("SELECT 1 FROM inference_hold_audit LIMIT 1").get()).toBeNull();
      }
    } finally {
      db.close();
    }

    const resolved = await recovery.resolve({
      workload: "granite",
      reason: "operator verified idle",
      endpointPort: 18200,
    });
    expect(resolved).toMatchObject({
      ok: true,
      outcome: "resolved",
      holdsDeleted: 1,
      fenceCleared: true,
    });
    expect(leases.active("granite")).toHaveLength(0);
  } finally {
    owner.stop();
    fixture.cleanup();
    setResidencyLeaseRegistry(previous);
  }
});

test("a resolution preview reports would_not_clear when another hold keeps the group fenced", async () => {
  const previous = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const fixture = durableHoldsFixture();
  const owner = createOwnerAdmission([group(18200, 18210)], {
    inferenceHolds: fixture.holds,
  });
  const recovery = createInferenceHoldRecovery(
    fixture.holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: () => Promise.resolve([{ id: 0, isProcessing: false }]),
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner);
    expect(fixture.holds.begin("kapitsa", "metal")).toBeDefined();
    const preview = await recovery.preview({ workload: "granite", endpointPort: 18200 });
    expect(preview).toMatchObject({
      ok: false,
      outcome: "would_not_clear",
      group: "metal",
      wouldClearFence: false,
    });
    expect(preview.wouldDeleteHoldIds).toHaveLength(1);
    expect(fixture.holds.state("granite")).toBe("current");
    expect(owner.snapshot()).toMatchObject([{ fenced: true }]);
  } finally {
    owner.stop();
    fixture.cleanup();
    setResidencyLeaseRegistry(previous);
  }
});

test("a resolution preview returns the refusals resolve returns", async () => {
  const holds = recoveryHolds();
  const owner = createOwnerAdmission([group(18200, 18210)]);
  const recovery = createInferenceHoldRecovery(
    holds,
    owner,
    { inspectInferenceHoldGeneration: () => "unchanged" },
    {
      readSlots: () => Promise.resolve([{ id: 0, isProcessing: true }]),
      sleep: () => Promise.resolve(),
    },
  );
  try {
    await fenceOwner(owner);
    const preview = await recovery.preview({ workload: "granite", endpointPort: 18200 });
    expect(preview).toMatchObject({
      ok: false,
      outcome: "refused",
      refusal: { reason: "slot_processing" },
    });
    expect(holds.resolveCalls).toEqual([]);
    expect(owner.snapshot()).toMatchObject([{ fenced: true }]);
  } finally {
    owner.stop();
  }
});

test("the agent preview procedure delegates to the installed recovery", async () => {
  const calls: unknown[] = [];
  const payload = {
    ok: true,
    outcome: "would_resolve" as const,
    workload: "granite",
    group: "metal",
    wouldDeleteHoldIds: ["hold-1"],
    wouldClearFence: true,
  };
  const recovery = {
    resolve: (): Promise<never> => Promise.reject(new Error("the preview must not resolve")),
    preview: (input: unknown): Promise<typeof payload> => {
      calls.push(input);
      return Promise.resolve(payload);
    },
    verify: (): Promise<boolean> => Promise.resolve(false),
    handleFenced: (): void => undefined,
  };
  const caller = router.createCaller({ inferenceHoldRecovery: recovery });
  const previewed = await caller.residencyResolveInferenceHoldPreview({
    workload: "granite",
    reason: "operator verified idle",
  });
  expect(previewed).toBe(payload);
  expect(calls).toEqual([{ workload: "granite" }]);
  const missingRecovery = await rejectionOf(
    router.createCaller({}).residencyResolveInferenceHoldPreview({
      workload: "granite",
      reason: "operator verified idle",
    }),
  );
  expect(missingRecovery instanceof Error ? missingRecovery.message : undefined).toBe(
    "ManagedInferenceHoldRecoveryUnavailable",
  );
});

for (const policy of ["baseline", "cutoff"] as const) {
  test(`paired ${policy} arrivals through warm HTTP and Worker RPC keep accepted work until settlement`, () =>
    exerciseOwnerIngress(policy));
}

const gatewayB = { ...RPC_CLAIMS, serviceId: "gateway-b" };

async function laterArrivals(port: number, policy: "baseline" | "cutoff"): Promise<string[]> {
  const accepted: string[] = [];
  for (let i = 0; i < 4; i++) {
    const id = `later-rpc-${String(i)}`;
    const result = submitWorkerChat(id, gatewayB);
    if (policy === "baseline") {
      expect(result.outcome).toBe("accepted");
      accepted.push(id);
    } else {
      expect(result).toMatchObject({ outcome: "rejected", rejection: { code: "overloaded" } });
    }
    const later = await chat(port, "later-http");
    expect(later.status).toBe(policy === "baseline" ? 200 : 429);
    const body = await later.text();
    if (policy === "baseline") expect(body).toContain("[DONE]");
  }
  return accepted;
}

async function settleLaterArrivals(accepted: string[], signal: AbortSignal): Promise<void> {
  for (const attemptId of accepted) {
    let completed = false;
    for await (const frame of currentWorkerRpcHost().stream(gatewayB, { attemptId }, signal)) {
      if (frame.frame === "event" && frame.event.type === "terminal") {
        expect(frame.event.terminal.outcome).toBe("completed");
        completed = true;
      }
    }
    expect(completed).toBe(true);
  }
}

async function exerciseOwnerIngress(policy: "baseline" | "cutoff"): Promise<void> {
  const temp = makeTempRuntime();
  const env = envForTemp(temp);
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const calls: string[] = [];
  const fg = engine(calls, "fg", "old-http");
  const cutoff = new OwnerProfileCutoff({
    maxSwitchWaitMs: 2000,
    verifyExclusiveIngress: (): boolean => true,
    classify: (): { ordering: { kind: "independent" } } => ({ ordering: { kind: "independent" } }),
  });
  const leases = createResidencyLeases();
  const priorLeases = getResidencyLeaseRegistry();
  let httpLeaseAcquisitions = 0;
  let afterFirstLease: (() => void) | undefined;
  setResidencyLeaseRegistry({
    ...leases,
    acquire(workload): ReturnType<typeof leases.acquire> {
      httpLeaseAcquisitions++;
      const granted = leases.acquire(workload);
      const notify = afterFirstLease;
      afterFirstLease = undefined;
      if (granted.ok) notify?.();
      return granted;
    },
  });
  const owner = createOwnerAdmission(
    [group(fg.server.port!, 18210)],
    policy === "baseline" ? {} : { profileCutoff: cutoff },
  );
  const uninstall = installLocalEngineForwarder(owner.forward);
  const host = createWorkerRpcHost({
    workerId: "worker",
    versions: [V1],
    residencyLeases: leases,
    ownerAdmission: owner,
  });
  const restore = publishWorkerRpcHost(host);
  const shutdown = new AbortController();
  let old: AsyncIterator<inferenceRpc.InferenceRpcStreamFrameV1> | undefined;
  let first: Response | undefined;
  try {
    writeModelHostState(
      {
        kind: "ModelHost",
        engine: "llamacpp",
        pid: process.pid,
        host: "127.0.0.1",
        port: fg.server.port!,
        modelAliases: ["rpc", "old-http", "later-http"],
        startedAt: "2026-11-27T15:00:00.000Z",
      },
      { name: "qwen" },
      resolveEnv(),
    );
    expect(submitWorkerChat("old-rpc").outcome).toBe("accepted");
    let switches = 0;
    const switchProfile = cutoff.apply(
      "worker",
      ({ from, to }) => {
        const idle = owner.isQuiescent() && leases.isQuiescent?.() === true;
        if (idle) switches++;
        return Promise.resolve(
          residencyApplyProfileRefusal({
            node: "worker",
            from,
            to,
            reason: idle ? "FixtureSwitchReached" : "OwnerNotIdle",
            detail: "fixture",
          }),
        );
      },
      shutdown.signal,
    );
    const parkedAtMs = Date.now();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof switchProfile>>>();
    afterFirstLease = (): void => {
      pending.resolve(
        switchProfile({
          requestId: "gateway-a:cold",
          independent: true,
          from: "resident",
          to: "cold",
          expectedOperationId: "old-selection",
          parkedAtMs,
          firstResponseDeadlineMs: parkedAtMs + 1000,
          switchMs: 80,
          readinessMs: 80,
          prefillMs: 80,
        }),
      );
    };
    first = await chat(fg.server.port!, "old-http");
    expect(first.status).toBe(200);
    const beforeLaterIngress = httpLeaseAcquisitions;
    const accepted = await laterArrivals(fg.server.port!, policy);
    if (policy === "baseline") expect(httpLeaseAcquisitions).toBeGreaterThan(beforeLaterIngress);
    else expect(httpLeaseAcquisitions).toBe(beforeLaterIngress);
    expect(switches).toBe(0);
    await settleLaterArrivals(accepted, shutdown.signal);
    expect(switches).toBe(0);
    old = host
      .stream(RPC_CLAIMS, { attemptId: "old-rpc" }, shutdown.signal)
      [Symbol.asyncIterator]();
    expect((await old.next()).value).toMatchObject({ frame: "event", event: { type: "accepted" } });
    expect((await old.next()).value).toMatchObject({ frame: "event", event: { type: "content" } });
    expect(calls[0]).toBe("fg:old-http");
    expect(calls.slice(1)).toEqual(
      Array<string>(policy === "baseline" ? 9 : 1).fill("fg:later-http"),
    );
    fg.bodyEnd.resolve(undefined);
    await first.text();
    expect((await old.next()).value).toMatchObject({
      frame: "event",
      event: { type: "terminal", terminal: { outcome: "completed" } },
    });
    await old.next();
    expect(await pending.promise).toMatchObject({ refusal: { reason: "FixtureSwitchReached" } });
    expect(switches).toBe(1);
  } finally {
    shutdown.abort();
    fg.bodyEnd.resolve(undefined);
    await old?.return?.(undefined);
    if (first?.bodyUsed === false) await first.text();
    host.close();
    restore();
    uninstall();
    setResidencyLeaseRegistry(priorLeases);
    owner.stop();
    await fg.server.stop(true);
    for (const [key, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    temp.cleanup();
  }
}
