import type { LocalEngineDispatch } from "@llamactl/core/residency/engine-forwarder";

import { expect, test } from "bun:test";

import { cancelLlamaCppStream } from "../../src/residency/llamacpp-stream-cancellation.js";

const TARGET = "http://127.0.0.1:18200/v1/chat/completions";

type RequestInfo = Parameters<typeof fetch>[0];
type RequestRedirect = NonNullable<RequestInit["redirect"]>;
type SlotRow = { id: number; is_processing: boolean };
type QueueItem = Response | Error | (() => Response | Error);
type ProbeCall = { url: string; redirect?: RequestRedirect; aborted?: boolean };
type Harness = {
  state: { owned: boolean };
  calls: ProbeCall[];
  log: string[];
  queue: QueueItem[];
  closes: number;
  closeTransport: () => Promise<void>;
  transport: typeof fetch;
};

function dispatch(owned?: () => boolean): LocalEngineDispatch {
  return {
    target: TARGET,
    deadlineMs: Number.MAX_SAFE_INTEGER,
    body: null,
    clientSignal: new AbortController().signal,
    principal: { bearer: null },
    send: () => Promise.reject(new Error("unused")),
    ...(owned === undefined ? {} : { stillOwnsTarget: owned }),
  };
}

function slotsResponse(arr: SlotRow[]): Response {
  return new Response(JSON.stringify(arr), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function busySlots(count: number): SlotRow[] {
  return Array.from({ length: count }, (_, id) => ({ id, is_processing: true }));
}

function idleSlots(count: number): SlotRow[] {
  return Array.from({ length: count }, (_, id) => ({ id, is_processing: false }));
}

function makeHarness(): Harness {
  const state = { owned: true };
  const calls: ProbeCall[] = [];
  const log: string[] = [];
  const queue: QueueItem[] = [];
  const transport = ((input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call: ProbeCall = { url };
    if (init?.redirect !== undefined) call.redirect = init.redirect;
    if (init?.signal?.aborted !== undefined) call.aborted = init.signal.aborted;
    calls.push(call);
    log.push("probe");
    const item = queue.shift();
    if (item === undefined) {
      state.owned = false;
      return Promise.resolve(slotsResponse([{ id: 0, is_processing: false }]));
    }
    const v = typeof item === "function" ? item() : item;
    return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
  }) as typeof fetch;
  const harness: Harness = {
    state,
    calls,
    log,
    queue,
    closes: 0,
    closeTransport: (): Promise<void> => Promise.resolve(),
    transport,
  };
  harness.closeTransport = (): Promise<void> => {
    harness.closes += 1;
    log.push("close");
    return Promise.resolve();
  };
  return harness;
}

test("does not probe when the dispatch has no ownership hook", async () => {
  const h = makeHarness();
  const result = await cancelLlamaCppStream(
    dispatch(),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(0);
  expect(h.closes).toBe(0);
});

test("does not probe when ownership is already false", async () => {
  const h = makeHarness();
  const result = await cancelLlamaCppStream(
    dispatch(() => false),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(0);
  expect(h.closes).toBe(0);
});

test("does not probe when the hard signal is aborted before cancellation", async () => {
  const h = makeHarness();
  const hardController = new AbortController();
  hardController.abort();
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    hardController.signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(0);
  expect(h.closes).toBe(0);
});

test("leaves the stream open when the first slot probe is idle", async () => {
  const h = makeHarness();
  h.queue.push(slotsResponse([{ id: 0, is_processing: false }]));
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(1);
  expect(h.closes).toBe(0);
  expect(h.calls[0]?.url).toBe("http://127.0.0.1:18200/slots");
  expect(h.calls[0]?.redirect).toBe("error");
  expect(h.calls[0]?.aborted).toBe(false);
});

test("closes once and returns true when a busy slot becomes idle", async () => {
  const h = makeHarness();
  h.queue.push(
    slotsResponse([{ id: 0, is_processing: true }]),
    slotsResponse([{ id: 0, is_processing: false }]),
  );
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBe(true);
  expect(h.calls).toHaveLength(2);
  expect(h.closes).toBe(1);
  expect(h.log).toEqual(["probe", "close", "probe"]);
});

test("leaves the stream open when the first probe is not OK", async () => {
  const h = makeHarness();
  h.queue.push(new Response(JSON.stringify([{ id: 0, is_processing: true }]), { status: 503 }));
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(1);
  expect(h.closes).toBe(0);
});

test.each([
  ["non-JSON text", "nope"],
  ["an empty slot list", "[]"],
  ["an object instead of a list", "{}"],
  ["a negative slot id", JSON.stringify([{ id: -1, is_processing: true }])],
  ["a fractional slot id", JSON.stringify([{ id: 0.5, is_processing: true }])],
  ["a non-boolean processing flag", JSON.stringify([{ id: 0, is_processing: "yes" }])],
  ["257 distinct busy slots", JSON.stringify(busySlots(257))],
  [
    "duplicate slot ids",
    JSON.stringify([
      { id: 0, is_processing: true },
      { id: 0, is_processing: true },
    ]),
  ],
])("rejects a malformed first-probe payload with %s", async (_label, body) => {
  const h = makeHarness();
  h.queue.push(new Response(body));
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(1);
  expect(h.closes).toBe(0);
});

test("does not treat an empty post-close slot list as idle", async () => {
  const h = makeHarness();
  h.queue.push(slotsResponse([{ id: 0, is_processing: true }]), slotsResponse([]));
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBe(false);
  expect(h.calls).toHaveLength(3);
  expect(h.closes).toBe(1);
  expect(h.log).toEqual(["probe", "close", "probe", "probe"]);
});

test("accepts the inclusive maximum of 256 distinct slots", async () => {
  const h = makeHarness();
  h.queue.push(slotsResponse(busySlots(256)), slotsResponse(idleSlots(256)));
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBe(true);
  expect(h.calls).toHaveLength(2);
  expect(h.closes).toBe(1);
});

test("rejects multiple slots when a single slot is required", async () => {
  const h = makeHarness();
  h.queue.push(
    slotsResponse([
      { id: 0, is_processing: true },
      { id: 1, is_processing: true },
    ]),
  );
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
    true,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(1);
  expect(h.closes).toBe(0);
});

test("accepts multiple slots by default when any busy slot becomes idle", async () => {
  const h = makeHarness();
  h.queue.push(
    slotsResponse([
      { id: 0, is_processing: true },
      { id: 1, is_processing: false },
    ]),
    slotsResponse([
      { id: 0, is_processing: false },
      { id: 1, is_processing: false },
    ]),
  );
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBe(true);
  expect(h.calls).toHaveLength(2);
  expect(h.closes).toBe(1);
});

test("accepts one busy then idle slot when a single slot is required", async () => {
  const h = makeHarness();
  h.queue.push(
    slotsResponse([{ id: 0, is_processing: true }]),
    slotsResponse([{ id: 0, is_processing: false }]),
  );
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
    true,
  );
  expect(result).toBe(true);
  expect(h.calls).toHaveLength(2);
  expect(h.closes).toBe(1);
});

test("leaves the stream open when the first probe transport rejects", async () => {
  const h = makeHarness();
  h.queue.push(new Error("econnrefused"));
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(1);
  expect(h.closes).toBe(0);
});

test("rejects a slot body above the byte cap", async () => {
  const h = makeHarness();
  h.queue.push(new Response(" ".repeat(2 * 1024 * 1024) + '[{"id":0,"is_processing":true}]'));
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(1);
  expect(h.closes).toBe(0);
});

test("accepts a padded slot body below the byte cap", async () => {
  const h = makeHarness();
  h.queue.push(
    new Response(" ".repeat(1024) + '[{"id":0,"is_processing":true}]'),
    slotsResponse([{ id: 0, is_processing: false }]),
  );
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBe(true);
  expect(h.calls).toHaveLength(2);
  expect(h.closes).toBe(1);
});

test("does not close when ownership is lost during the first busy probe", async () => {
  const h = makeHarness();
  h.queue.push(() => {
    h.state.owned = false;
    return slotsResponse([{ id: 0, is_processing: true }]);
  });
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(1);
  expect(h.closes).toBe(0);
});

test("returns false without entering the poll loop when ownership is lost in closeTransport", async () => {
  const h = makeHarness();
  h.queue.push(slotsResponse([{ id: 0, is_processing: true }]));
  h.closeTransport = (): Promise<void> => {
    h.state.owned = false;
    h.closes += 1;
    h.log.push("close");
    return Promise.resolve();
  };
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBe(false);
  expect(h.calls).toHaveLength(1);
  expect(h.closes).toBe(1);
});

test("returns false when ownership is lost during the post-close idle probe", async () => {
  const h = makeHarness();
  h.queue.push(slotsResponse([{ id: 0, is_processing: true }]), () => {
    h.state.owned = false;
    return slotsResponse([{ id: 0, is_processing: false }]);
  });
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    new AbortController().signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBe(false);
  expect(h.calls).toHaveLength(2);
  expect(h.closes).toBe(1);
});

test("does not close when the hard signal aborts during the first busy probe", async () => {
  const h = makeHarness();
  const hardController = new AbortController();
  h.queue.push(() => {
    hardController.abort();
    return slotsResponse([{ id: 0, is_processing: true }]);
  });
  const result = await cancelLlamaCppStream(
    dispatch(() => h.state.owned),
    hardController.signal,
    h.closeTransport,
    h.transport,
  );
  expect(result).toBeUndefined();
  expect(h.calls).toHaveLength(1);
  expect(h.closes).toBe(0);
});
