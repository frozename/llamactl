/**
 * #367 — llama.cpp sleep/wake control responses are small JSON payloads.
 * These fixtures stream exact bytes through injected fetches so an over-cap
 * body proves both the control outcome and the cancellation of the unread tail.
 */
import type { DrainToken, ResidencyLeases } from "@llamactl/core/residency/leases";
import type {
  LlamacppSleepController,
  SleepCapability,
  SleepMember,
} from "@llamactl/core/residency/llamacpp-sleep";

import {
  createResidencyLeases,
  getResidencyLeaseRegistry,
  setResidencyLeaseRegistry,
} from "@llamactl/core/residency/leases";
import { createLlamacppSleepController } from "@llamactl/core/residency/llamacpp-sleep";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import * as llamacppSleepClient from "../../src/residency/llamacpp-sleep-client.js";
import { createLlamacppWakeDriver } from "../../src/residency/llamacpp-wake-client.js";
import { createTargetAdmissionAuthority } from "../../src/workload/admission.js";

const CAP = 1024 * 1024;
const CHUNK = 64 * 1024;
// Several chunks past the cap, so a reader that drains the whole body pulls
// well beyond CAP + CHUNK and the bounded-pull assertions can fail.
const OVER_CAP_BYTES = CAP + 4 * CHUNK;
const ENDPOINT = { host: "127.0.0.1", port: 9 };

const GUARDED_CAPABILITY: SleepCapability = {
  kind: "guarded-sleep",
  fork: "ggml-org",
  build: "b1",
};

let previousRegistry: ResidencyLeases | null = null;

beforeEach(() => {
  previousRegistry = getResidencyLeaseRegistry();
  setResidencyLeaseRegistry(createResidencyLeases());
});

afterEach(() => {
  setResidencyLeaseRegistry(previousRegistry);
});

type BodySource = {
  stream: ReadableStream<Uint8Array>;
  readonly pulledBytes: number;
  readonly cancelled: boolean;
};

function makeBodySource(bytes: Uint8Array): BodySource {
  const state = { pulledBytes: 0, cancelled: false };
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + CHUNK, bytes.byteLength);
        controller.enqueue(bytes.subarray(offset, end));
        state.pulledBytes += end - offset;
        offset = end;
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get pulledBytes(): number {
      return state.pulledBytes;
    },
    get cancelled(): boolean {
      return state.cancelled;
    },
  };
}

function asciiBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function paddedAsciiJson(prefix: string, suffix: string, totalBytes: number): Uint8Array {
  const fixedBytes = asciiBytes(prefix).byteLength + asciiBytes(suffix).byteLength;
  const padBytes = totalBytes - fixedBytes;
  if (padBytes < 0) {
    throw new Error("control body fixture is smaller than its JSON envelope");
  }
  return asciiBytes(`${prefix}${"x".repeat(padBytes)}${suffix}`);
}

function paddedPropsBytes(isSleeping: boolean, totalBytes: number): Uint8Array {
  return paddedAsciiJson(
    `{"is_sleeping":${isSleeping ? "true" : "false"},"pad":"`,
    '"}',
    totalBytes,
  );
}

function paddedSlotRestoreBytes(totalBytes: number): Uint8Array {
  return paddedAsciiJson(`{"n_restored":42,"pad":"`, '"}', totalBytes);
}

function streamedJsonResponse(source: BodySource): Response {
  return new Response(source.stream, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function requestUrl(input: unknown): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

type FetchImplementation = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
) => Promise<Response>;

function asFetch(impl: FetchImplementation): typeof globalThis.fetch {
  return impl as unknown as typeof globalThis.fetch;
}

function sleepControlFetch(
  propsBytes: Uint8Array,
  propsBodies: BodySource[],
): typeof globalThis.fetch {
  return asFetch((input, init) => {
    const url = requestUrl(input);
    if (init?.method === "POST" && url.pathname === "/sleep") {
      return Promise.resolve(Response.json({}));
    }
    if (init?.method === "GET" && url.pathname === "/props") {
      const source = makeBodySource(propsBytes);
      propsBodies.push(source);
      return Promise.resolve(streamedJsonResponse(source));
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  });
}

type WakeFetchRoutes = {
  propsBytes: Uint8Array;
  slotBytes: Uint8Array | undefined;
  propsBodies: BodySource[];
  slotBodies: BodySource[];
};

function wakeControlFetch(routes: WakeFetchRoutes): typeof globalThis.fetch {
  return asFetch((input, init) => {
    const url = requestUrl(input);
    if (init?.method === "POST" && url.pathname === "/wake") {
      return Promise.resolve(Response.json({}));
    }
    if (init?.method === "GET" && url.pathname === "/props") {
      const source = makeBodySource(routes.propsBytes);
      routes.propsBodies.push(source);
      return Promise.resolve(streamedJsonResponse(source));
    }
    if (init?.method === "POST" && url.pathname.startsWith("/slots/")) {
      if (routes.slotBytes === undefined) {
        return Promise.resolve(new Response("slot fixture missing", { status: 500 }));
      }
      const source = makeBodySource(routes.slotBytes);
      routes.slotBodies.push(source);
      return Promise.resolve(streamedJsonResponse(source));
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  });
}

type ErroringSlotBody = {
  /** Resolves once the driver has started pulling the slot restore body. */
  readonly pulling: Promise<void>;
  readonly errored: boolean;
};

/**
 * Wake routes whose slot restore reply sends a partial JSON prefix and then
 * stalls until the request signal aborts, at which point the body stream
 * errors. This drives readSlotRestoreBody's thrown-read classification.
 */
function erroringSlotWakeFetch(propsBytes: Uint8Array): {
  fetch: typeof globalThis.fetch;
  slot: ErroringSlotBody;
} {
  const state = { errored: false };
  let markPulling: () => void = () => undefined;
  const pulling = new Promise<void>((resolve) => {
    markPulling = resolve;
  });
  const fetch = asFetch((input, init) => {
    const url = requestUrl(input);
    if (init?.method === "POST" && url.pathname === "/wake") {
      return Promise.resolve(Response.json({}));
    }
    if (init?.method === "GET" && url.pathname === "/props") {
      return Promise.resolve(streamedJsonResponse(makeBodySource(propsBytes)));
    }
    if (init?.method === "POST" && url.pathname.startsWith("/slots/")) {
      const signal = init.signal;
      if (signal === undefined || signal === null) {
        return Promise.resolve(new Response("slot request carried no signal", { status: 500 }));
      }
      let sentPrefix = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller): Promise<void> | undefined {
            if (!sentPrefix) {
              sentPrefix = true;
              controller.enqueue(asciiBytes('{"n_restored":'));
              return undefined;
            }
            markPulling();
            return new Promise<void>((resolve) => {
              const fail = (): void => {
                state.errored = true;
                controller.error(new Error("slot restore body stream failed"));
                resolve();
              };
              if (signal.aborted) {
                fail();
                return;
              }
              signal.addEventListener("abort", fail, { once: true });
            });
          },
        },
        { highWaterMark: 0 },
      );
      return Promise.resolve(
        new Response(stream, { status: 200, headers: { "content-type": "application/json" } }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  });
  return {
    fetch,
    slot: {
      pulling,
      get errored(): boolean {
        return state.errored;
      },
    },
  };
}

function memberSpec(id: string): SleepMember {
  return {
    id,
    runtimeKey: `rk-${id}`,
    specDigest: `d-${id}`,
    allocationGiB: 8,
    capability: GUARDED_CAPABILITY,
  };
}

function makeSharedSleepController(): LlamacppSleepController {
  const authority = createTargetAdmissionAuthority();
  const controller = llamacppSleepClient.createSharedBudgetSleepController({
    authority,
    targetIdentity: "node-a",
    budgetGiB: () => 10,
  });
  controller.register(memberSpec("a"), "ready");
  controller.register(memberSpec("b"), "sleeping");
  return controller;
}

function makeWakeController(): LlamacppSleepController {
  const controller = createLlamacppSleepController({ budgetGiB: 10 });
  controller.register(memberSpec("b"), "sleeping");
  return controller;
}

function sleptController(cacheIdentity: string): LlamacppSleepController {
  const controller = createLlamacppSleepController({ budgetGiB: 10 });
  controller.register(memberSpec("b"), "ready");
  expect(controller.requestSleep("b").kind).toBe("sleep");
  controller.sleepSettled("b", "slept", cacheIdentity);
  return controller;
}

type StopCounter = { count: number };
type VerifiedStop = (drain: DrainToken) => Promise<{ ok: true }>;

function recordingVerifiedStop(stops: StopCounter): VerifiedStop {
  return () => {
    stops.count += 1;
    return Promise.resolve({ ok: true });
  };
}

describe("#367 llama.cpp control body cap", () => {
  test("exports LLAMACPP_CONTROL_MAX_BODY_BYTES as one MiB", () => {
    const mod = llamacppSleepClient as unknown as Record<string, unknown>;
    expect(mod["LLAMACPP_CONTROL_MAX_BODY_BYTES"]).toBe(CAP);
  });

  test("sleep confirmation over the cap is unconfirmed, cancelled, and stopped", async () => {
    const propsBytes = paddedPropsBytes(true, OVER_CAP_BYTES);
    expect(propsBytes.byteLength).toBe(OVER_CAP_BYTES);
    const propsBodies: BodySource[] = [];
    const controller = makeSharedSleepController();
    const stops: StopCounter = { count: 0 };
    const driver = llamacppSleepClient.createAgentLlamacppSleepDriver({
      controller,
      memberId: "a",
      endpoint: ENDPOINT,
      verifiedStop: recordingVerifiedStop(stops),
      fetch: sleepControlFetch(propsBytes, propsBodies),
    });

    const outcome = await driver.sleep();

    expect(outcome).toEqual({
      kind: "stopped",
      trigger: "SleepUnconfirmed",
      httpStatus: 200,
      reservation: "released",
    });
    expect(stops.count).toBe(1);
    expect(propsBodies).toHaveLength(1);
    expect(propsBodies[0]?.cancelled).toBe(true);
    expect(propsBodies[0]?.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
    expect(propsBodies[0]?.pulledBytes).toBeLessThan(OVER_CAP_BYTES);
  });

  test("wake readiness over the cap never qualifies and every props stream is cancelled", async () => {
    const propsBytes = paddedPropsBytes(false, OVER_CAP_BYTES);
    const propsBodies: BodySource[] = [];
    const slotBodies: BodySource[] = [];
    const controller = makeWakeController();
    const driver = createLlamacppWakeDriver({
      controller,
      memberId: "b",
      endpoint: ENDPOINT,
      wakeTimeoutMs: 200,
      readinessTimeoutMs: 300,
      readinessPollMs: 20,
      fetch: wakeControlFetch({
        propsBytes,
        slotBytes: undefined,
        propsBodies,
        slotBodies,
      }),
    });

    const outcome = await driver.wake({});

    expect(outcome).toEqual({ kind: "wake-failed", outcome: "readiness-failed" });
    expect(propsBodies.length).toBeGreaterThan(0);
    for (const body of propsBodies) {
      expect(body.cancelled).toBe(true);
      expect(body.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
      expect(body.pulledBytes).toBeLessThan(OVER_CAP_BYTES);
    }
    expect(slotBodies).toHaveLength(0);
  });

  test("slot restore over the cap is invalid, cancelled, and leaves the cache cold", async () => {
    const propsBytes = asciiBytes(JSON.stringify({ is_sleeping: false }));
    const slotBytes = paddedSlotRestoreBytes(OVER_CAP_BYTES);
    expect(slotBytes.byteLength).toBe(OVER_CAP_BYTES);
    const propsBodies: BodySource[] = [];
    const slotBodies: BodySource[] = [];
    const controller = sleptController("kv-1");
    const driver = createLlamacppWakeDriver({
      controller,
      memberId: "b",
      endpoint: ENDPOINT,
      cacheIdentity: "kv-1",
      slot: { id: 0, filename: "b.kvslot" },
      wakeTimeoutMs: 200,
      readinessTimeoutMs: 300,
      readinessPollMs: 20,
      fetch: wakeControlFetch({
        propsBytes,
        slotBytes,
        propsBodies,
        slotBodies,
      }),
    });

    const outcome = await driver.wake({ cacheIdentity: "kv-1" });

    expect(outcome).toEqual({
      kind: "woke",
      slots: "discard",
      slotRestore: { ok: false, reason: "SlotRestoreInvalidResponse" },
    });
    expect(slotBodies).toHaveLength(1);
    expect(slotBodies[0]?.cancelled).toBe(true);
    expect(slotBodies[0]?.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
    expect(slotBodies[0]?.pulledBytes).toBeLessThan(OVER_CAP_BYTES);
  });

  test("a valid props body exactly at the cap still confirms sleep", async () => {
    const propsBytes = paddedPropsBytes(true, CAP);
    expect(propsBytes.byteLength).toBe(CAP);
    const propsBodies: BodySource[] = [];
    const controller = makeSharedSleepController();
    const stops: StopCounter = { count: 0 };
    const driver = llamacppSleepClient.createAgentLlamacppSleepDriver({
      controller,
      memberId: "a",
      endpoint: ENDPOINT,
      verifiedStop: recordingVerifiedStop(stops),
      fetch: sleepControlFetch(propsBytes, propsBodies),
    });

    const outcome = await driver.sleep();

    expect(outcome).toEqual({ kind: "slept", reservation: "released" });
    expect(stops.count).toBe(0);
    expect(propsBodies).toHaveLength(1);
    expect(propsBodies[0]?.pulledBytes).toBe(CAP);
  });

  test("a realistic props body with a large chat template still qualifies wake readiness", async () => {
    const templatePiece =
      "{% if message.role == 'user' %}User: {{ message.content }}{% else %}Assistant: {{ message.content }}{% endif %}\n";
    const chatTemplate = templatePiece.repeat(Math.ceil((200 * 1024) / templatePiece.length));
    const propsBytes = asciiBytes(
      JSON.stringify({ is_sleeping: false, chat_template: chatTemplate }),
    );
    expect(propsBytes.byteLength).toBeGreaterThan(200 * 1024);
    expect(propsBytes.byteLength).toBeLessThan(CAP);
    const propsBodies: BodySource[] = [];
    const slotBodies: BodySource[] = [];
    const controller = makeWakeController();
    const driver = createLlamacppWakeDriver({
      controller,
      memberId: "b",
      endpoint: ENDPOINT,
      wakeTimeoutMs: 200,
      readinessTimeoutMs: 300,
      readinessPollMs: 20,
      fetch: wakeControlFetch({
        propsBytes,
        slotBytes: undefined,
        propsBodies,
        slotBodies,
      }),
    });

    const outcome = await driver.wake({});

    expect(outcome).toEqual({ kind: "woke", slots: "discard" });
    expect(propsBodies).toHaveLength(1);
    expect(propsBodies[0]?.pulledBytes).toBe(propsBytes.byteLength);
  });

  test("a slot restore body that errors after the external abort is a cancelled wake", async () => {
    const propsBytes = asciiBytes(JSON.stringify({ is_sleeping: false }));
    const routes = erroringSlotWakeFetch(propsBytes);
    const controller = sleptController("kv-1");
    const external = new AbortController();
    const driver = createLlamacppWakeDriver({
      controller,
      memberId: "b",
      endpoint: ENDPOINT,
      cacheIdentity: "kv-1",
      slot: { id: 0, filename: "b.kvslot" },
      wakeTimeoutMs: 200,
      readinessTimeoutMs: 300,
      readinessPollMs: 20,
      slotRestoreTimeoutMs: 10_000,
      fetch: routes.fetch,
    });

    const pending = driver.wake({ signal: external.signal, cacheIdentity: "kv-1" });
    await routes.slot.pulling;
    external.abort();
    const outcome = await pending;

    expect(routes.slot.errored).toBe(true);
    expect(outcome).toEqual({ kind: "wake-failed", outcome: "cancelled" });
  });

  test("a slot restore body that errors after the slot timeout is SlotRestoreTimedOut", async () => {
    const propsBytes = asciiBytes(JSON.stringify({ is_sleeping: false }));
    const routes = erroringSlotWakeFetch(propsBytes);
    const controller = sleptController("kv-1");
    const driver = createLlamacppWakeDriver({
      controller,
      memberId: "b",
      endpoint: ENDPOINT,
      cacheIdentity: "kv-1",
      slot: { id: 0, filename: "b.kvslot" },
      wakeTimeoutMs: 200,
      readinessTimeoutMs: 300,
      readinessPollMs: 20,
      slotRestoreTimeoutMs: 50,
      fetch: routes.fetch,
    });

    const outcome = await driver.wake({ cacheIdentity: "kv-1" });

    expect(routes.slot.errored).toBe(true);
    expect(outcome).toEqual({
      kind: "woke",
      slots: "discard",
      slotRestore: { ok: false, reason: "SlotRestoreTimedOut" },
    });
  });
});
