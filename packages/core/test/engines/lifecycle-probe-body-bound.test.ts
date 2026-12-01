// Part of #367
import { describe, expect, test } from "bun:test";

import * as lifecycleModule from "../../src/engines/lifecycle.js";
import { checkServingReadiness, pollUntilModelIds } from "../../src/engines/lifecycle.js";

const CAP = 1024 * 1024;
const CHUNK = 64 * 1024;

const ENDPOINT = { host: "127.0.0.1", port: 18080 };

type FetchStub = (input: Request | URL | string, init?: RequestInit) => Promise<Response>;
type ChunkIterator = Iterator<Uint8Array, void, unknown> | AsyncIterator<Uint8Array, void, unknown>;
type TrackedBodySource = readonly Uint8Array[] | ChunkIterator;

function isChunkIterator(source: TrackedBodySource): source is ChunkIterator {
  return typeof (source as ChunkIterator).next === "function";
}

function trackedBody(source: TrackedBodySource): {
  stream: ReadableStream<Uint8Array>;
  state: { pulledBytes: number; cancelled: boolean };
} {
  const state = { pulledBytes: 0, cancelled: false };
  const iterator: ChunkIterator = isChunkIterator(source) ? source : source[Symbol.iterator]();
  const pull = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    const next = await iterator.next();
    if (next.done === true) {
      controller.close();
      return;
    }
    state.pulledBytes += next.value.byteLength;
    controller.enqueue(next.value);
  };
  const cancel = (): void => {
    state.cancelled = true;
  };
  const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
  return { stream, state };
}

function utf8Chunks(text: string): Uint8Array[] {
  return [new TextEncoder().encode(text)];
}

function* paddedJsonChunks(
  prefix: string,
  totalBytes: number,
  suffix: string,
): Generator<Uint8Array, void, unknown> {
  const encoder = new TextEncoder();
  const paddingLength =
    totalBytes - encoder.encode(prefix).byteLength - encoder.encode(suffix).byteLength;
  const bytes = encoder.encode(`${prefix}${"x".repeat(paddingLength)}${suffix}`);
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    yield bytes.subarray(offset, offset + CHUNK);
  }
}

function stalledChunks(): AsyncIterator<Uint8Array, void, unknown> {
  return {
    next: () =>
      new Promise<IteratorResult<Uint8Array, void>>(() => {
        // Never settles: models an engine that stops sending body bytes.
      }),
  };
}

function singleResponseFetch(response: Response): typeof fetch {
  return (() => Promise.resolve(response)) as unknown as typeof fetch;
}

function installFetchTripwire(): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  const tripwire: FetchStub = (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    return Promise.reject(new Error("globalThis.fetch must not be used"));
  };
  globalThis.fetch = tripwire as unknown as typeof fetch;
  return {
    calls,
    restore: (): void => {
      globalThis.fetch = originalFetch;
    },
  };
}

describe("checkServingReadiness body bounds", () => {
  test("R1: a non-matching readiness status cancels an unread body", async () => {
    const body = trackedBody(utf8Chunks('{"status":"loading"}'));
    const response = new Response(body.stream, { status: 503 });
    const tripwire = installFetchTripwire();
    try {
      const result = await checkServingReadiness(
        ENDPOINT,
        { path: "/ready", expectJson: { status: "ready" } },
        { fetch: singleResponseFetch(response) },
      );
      expect(result).toBe(false);
      expect(body.state.cancelled).toBe(true);
      expect(tripwire.calls).toEqual([]);
    } finally {
      tripwire.restore();
    }
  });

  test("R2: a matching status without expectJson cancels an unread body", async () => {
    const body = trackedBody(utf8Chunks('{"status":"ready"}'));
    const response = new Response(body.stream, { status: 200 });
    const tripwire = installFetchTripwire();
    try {
      const result = await checkServingReadiness(
        ENDPOINT,
        { path: "/ready" },
        { fetch: singleResponseFetch(response) },
      );
      expect(result).toBe(true);
      expect(body.state.cancelled).toBe(true);
      expect(tripwire.calls).toEqual([]);
    } finally {
      tripwire.restore();
    }
  });

  test("R3: an over-cap content-length is rejected before any body pull", async () => {
    const body = trackedBody(utf8Chunks('{"status":"ready"}'));
    const response = new Response(body.stream, {
      status: 200,
      headers: { "content-length": "2097152" },
    });
    const tripwire = installFetchTripwire();
    try {
      const result = await checkServingReadiness(
        ENDPOINT,
        { path: "/ready", expectJson: { status: "ready" } },
        { fetch: singleResponseFetch(response) },
      );
      expect(result).toBe(false);
      expect(body.state.pulledBytes).toBe(0);
      expect(body.state.cancelled).toBe(true);
      expect(tripwire.calls).toEqual([]);
    } finally {
      tripwire.restore();
    }
  });

  test("R4: a streamed over-cap readiness body is bounded and cancelled", async () => {
    const body = trackedBody(paddedJsonChunks('{"status":"ready","pad":"', 4 * CAP, '"}'));
    const response = new Response(body.stream, { status: 200 });
    const tripwire = installFetchTripwire();
    try {
      const result = await checkServingReadiness(
        ENDPOINT,
        { path: "/ready", expectJson: { status: "ready" } },
        { fetch: singleResponseFetch(response) },
      );
      expect(result).toBe(false);
      expect(body.state.cancelled).toBe(true);
      expect(body.state.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
      expect(tripwire.calls).toEqual([]);
    } finally {
      tripwire.restore();
    }
  });

  test("R5: a body pull that never settles is bounded and cancelled", async () => {
    const body = trackedBody(stalledChunks());
    const response = new Response(body.stream, { status: 200 });
    const tripwire = installFetchTripwire();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const probe = checkServingReadiness(
        ENDPOINT,
        { path: "/ready", expectJson: { status: "ready" } },
        { fetch: singleResponseFetch(response), timeoutMs: 50 },
      ).then((value) => ({ settled: true as const, value }));
      const deadline = new Promise<{ settled: false }>((resolve) => {
        timeout = setTimeout(() => {
          resolve({ settled: false });
        }, 1000);
      });
      const outcome = await Promise.race([probe, deadline]);
      if (timeout !== undefined) clearTimeout(timeout);
      expect(outcome.settled).toBe(true);
      if (!outcome.settled) return;
      expect(outcome.value).toBe(false);
      expect(body.state.cancelled).toBe(true);
      expect(tripwire.calls).toEqual([]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      tripwire.restore();
    }
  });

  test("R6: the probe body cap is one MiB", () => {
    expect(
      (lifecycleModule as unknown as Record<string, unknown>)["ENGINE_PROBE_MAX_BODY_BYTES"],
    ).toBe(CAP);
  });

  test("guard: a valid readiness body just under the cap is accepted", async () => {
    const body = trackedBody(paddedJsonChunks('{"status":"ready","pad":"', CAP - 256, '"}'));
    const response = new Response(body.stream, { status: 200 });
    const tripwire = installFetchTripwire();
    try {
      const result = await checkServingReadiness(
        ENDPOINT,
        { path: "/ready", expectJson: { status: "ready" } },
        { fetch: singleResponseFetch(response) },
      );
      expect(result).toBe(true);
      expect(body.state.cancelled).toBe(false);
      expect(tripwire.calls).toEqual([]);
    } finally {
      tripwire.restore();
    }
  });
});

describe("pollUntilModelIds body bounds", () => {
  test("R7: non-2xx model-list responses cancel every unread body", async () => {
    const states: { pulledBytes: number; cancelled: boolean }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      const body = trackedBody(utf8Chunks('{"data":[{"id":"m"}]}'));
      states.push(body.state);
      return Promise.resolve(new Response(body.stream, { status: 503 }));
    }) as unknown as typeof fetch;
    try {
      const result = await pollUntilModelIds(ENDPOINT, 150);
      expect(result).toEqual({ ready: false, modelIds: [] });
      expect(states.length).toBeGreaterThanOrEqual(1);
      for (const state of states) {
        expect(state.cancelled).toBe(true);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("R8: streamed over-cap model-list bodies are bounded and cancelled", async () => {
    const states: { pulledBytes: number; cancelled: boolean }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      const body = trackedBody(paddedJsonChunks('{"data":[{"id":"m"}],"pad":"', 4 * CAP, '"}'));
      states.push(body.state);
      return Promise.resolve(new Response(body.stream, { status: 200 }));
    }) as unknown as typeof fetch;
    try {
      const result = await pollUntilModelIds(ENDPOINT, 300);
      expect(result).toEqual({ ready: false, modelIds: [] });
      expect(states.length).toBeGreaterThanOrEqual(1);
      for (const state of states) {
        expect(state.cancelled).toBe(true);
        expect(state.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
