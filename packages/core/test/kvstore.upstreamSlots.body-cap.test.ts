import { expect, test } from "bun:test";

import { UpstreamSlotClient } from "../src/kvstore/index.js";
import * as upstreamSlots from "../src/kvstore/upstreamSlots.js";

const CAP = 1024 * 1024;
const CHUNK = 64 * 1024;

interface BodyState {
  pulledBytes: number;
  cancelled: boolean;
}

function paddedSlotJson(totalBytes: number): string {
  const prefix = '{"pad":"';
  const suffix =
    '","n_saved":7,"n_restored":7,"slots":{"api_version":2,"supports_request_handle":true,"supports_save_handle":true}}';
  const padLength = totalBytes - prefix.length - suffix.length;
  if (padLength < 0) throw new Error("requested body is too small for the JSON envelope");
  return prefix + "x".repeat(padLength) + suffix;
}

function* iterateBodyChunks(body: string): Generator<Uint8Array, void, undefined> {
  const bytes = new TextEncoder().encode(body);
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    yield bytes.subarray(offset, Math.min(offset + CHUNK, bytes.byteLength));
  }
}

function createChunkedBodyStream(body: string): {
  stream: ReadableStream<Uint8Array>;
  state: BodyState;
} {
  const chunks = iterateBodyChunks(body);
  const state: BodyState = { pulledBytes: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        const next = chunks.next();
        if (next.done) {
          controller.close();
          return;
        }
        state.pulledBytes += next.value.byteLength;
        controller.enqueue(next.value);
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

test("exports SLOT_RESPONSE_MAX_BODY_BYTES as one MiB", () => {
  expect((upstreamSlots as Record<string, unknown>)["SLOT_RESPONSE_MAX_BODY_BYTES"]).toBe(CAP);
});

test("supportsRequestHandle refuses and cancels an oversized chunked props body", async () => {
  const { stream, state } = createChunkedBodyStream(paddedSlotJson(4 * CAP));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: Request | URL | string, _init?: RequestInit) =>
    Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )) as typeof fetch;
  try {
    const client = new UpstreamSlotClient("http://127.0.0.1:1");
    const result = await client.supportsRequestHandle();
    expect(result).toBe(false);
    expect(state.cancelled).toBe(true);
    expect(state.pulledBytes).toBeLessThanOrEqual(CAP + 2 * CHUNK);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("save refuses and cancels an oversized chunked response body", async () => {
  const { stream, state } = createChunkedBodyStream(paddedSlotJson(4 * CAP));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: Request | URL | string, _init?: RequestInit) =>
    Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )) as typeof fetch;
  try {
    const client = new UpstreamSlotClient("http://127.0.0.1:1");
    const result = await client.save(1, "slot.bin");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected save failure");
    expect(result.reason).toBe("invalid_response");
    expect(state.cancelled).toBe(true);
    expect(state.pulledBytes).toBeLessThanOrEqual(CAP + 2 * CHUNK);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("restore refuses an oversized declared content-length before reading", async () => {
  const { stream, state } = createChunkedBodyStream(paddedSlotJson(4 * CAP));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: Request | URL | string, _init?: RequestInit) =>
    Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: {
          "content-length": String(4 * CAP),
          "content-type": "application/json",
        },
      }),
    )) as typeof fetch;
  try {
    const client = new UpstreamSlotClient("http://127.0.0.1:1");
    const result = await client.restore(1, "slot.bin");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected restore failure");
    expect(result.reason).toBe("invalid_response");
    expect(state.pulledBytes).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("save refuses a stalled response body", async () => {
  const state: BodyState = { pulledBytes: 0, cancelled: false };
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller): void {
        streamController = controller;
      },
      pull(): Promise<void> {
        return new Promise<void>(() => undefined);
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: Request | URL | string, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => {
      streamController.error(new DOMException("aborted", "AbortError"));
    });
    return Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  }) as typeof fetch;
  try {
    const client = new UpstreamSlotClient("http://127.0.0.1:1");
    const sentinel = Symbol("stalled body sentinel");
    let sentinelTimer: ReturnType<typeof setTimeout> | undefined;
    const sentinelPromise = new Promise<typeof sentinel>((resolve) => {
      sentinelTimer = setTimeout(() => {
        resolve(sentinel);
      }, 12_500);
    });
    const outcome = await Promise.race([client.save(1, "stall.bin"), sentinelPromise]);
    clearTimeout(sentinelTimer);
    expect(outcome).not.toBe(sentinel);
    if (outcome === sentinel) throw new Error("stalled body was not refused");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("expected save failure");
    expect(outcome.reason).toBe("invalid_response");
  } finally {
    globalThis.fetch = originalFetch;
  }
}, 20_000);

test("save accepts a response body exactly at the cap", async () => {
  const { stream, state } = createChunkedBodyStream(paddedSlotJson(CAP));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: Request | URL | string, _init?: RequestInit) =>
    Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )) as typeof fetch;
  try {
    const client = new UpstreamSlotClient("http://127.0.0.1:1");
    const result = await client.save(1, "slot.bin");
    expect(result).toEqual({ ok: true, tokensSaved: 7 });
    expect(state.cancelled).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("supportsRequestHandle accepts a small props body with the capability", async () => {
  const body = JSON.stringify({
    slots: {
      api_version: 2,
      supports_request_handle: true,
      supports_save_handle: true,
    },
  });
  const { stream, state } = createChunkedBodyStream(body);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: Request | URL | string, _init?: RequestInit) =>
    Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )) as typeof fetch;
  try {
    const client = new UpstreamSlotClient("http://127.0.0.1:1");
    expect(await client.supportsRequestHandle()).toBe(true);
    expect(state.cancelled).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function withNon2xxBody(
  status: number,
  run: (client: UpstreamSlotClient) => Promise<void>,
): Promise<BodyState> {
  const { stream, state } = createChunkedBodyStream(paddedSlotJson(4 * CAP));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: Request | URL | string, _init?: RequestInit) =>
    Promise.resolve(
      new Response(stream, {
        status,
        headers: { "content-type": "application/json" },
      }),
    )) as typeof fetch;
  try {
    await run(new UpstreamSlotClient("http://127.0.0.1:1"));
    // Let the fire-and-forget cancel settle before the caller inspects state.
    await Promise.resolve();
    return state;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("save cancels the unread body of a 500 response without pulling it", async () => {
  const state = await withNon2xxBody(500, async (client) => {
    const result = await client.save(1, "slot.bin");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected save failure");
    expect(result.reason).toBe("http_error");
  });
  expect(state.cancelled).toBe(true);
  expect(state.pulledBytes).toBe(0);
});

test("restore cancels the unread body of a 404 response without pulling it", async () => {
  const state = await withNon2xxBody(404, async (client) => {
    const result = await client.restore(1, "slot.bin");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected restore failure");
    expect(result.reason).toBe("not_found");
  });
  expect(state.cancelled).toBe(true);
  expect(state.pulledBytes).toBe(0);
});

test("supportsRequestHandle cancels the unread body of a non-2xx props response", async () => {
  const state = await withNon2xxBody(503, async (client) => {
    expect(await client.supportsRequestHandle()).toBe(false);
  });
  expect(state.cancelled).toBe(true);
  expect(state.pulledBytes).toBe(0);
});
