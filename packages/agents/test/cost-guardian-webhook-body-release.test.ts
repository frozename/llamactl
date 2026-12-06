// Part of #367
/* eslint-disable @typescript-eslint/require-await -- Stream fakes answer synchronously, so their async bodies have nothing to await; every request still goes through the default fetch path with global fetch replaced. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { type GuardianDecision, postGuardianWebhook } from "../src/index.js";

const HOOK_URL = "https://example.com/cost-alerts";
const TIMEOUT_MS = 2000;

const DECISION: GuardianDecision = {
  ts: "2026-04-19T00:00:00Z",
  tier: "warn",
  reason: "daily 60%",
  thresholdCrossed: 0.5,
  deregisterTarget: null,
};

interface StreamFetchOptions {
  chunks: number;
  chunkBytes: number;
  cancelRejects?: boolean;
  cancelNeverSettles?: boolean;
  chunkText?: string;
  leadingEmptyChunk?: boolean;
}

function makeStreamFetch(
  status: number,
  options: StreamFetchOptions,
): { pulled: { bytes: number }; cancels: { count: number } } {
  const pulled = { bytes: 0 };
  const cancels = { count: 0 };
  const encoder = new TextEncoder();
  let sent = 0;
  let emptySent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller): void {
      if (options.leadingEmptyChunk && !emptySent) {
        emptySent = true;
        controller.enqueue(new Uint8Array(0));
        return;
      }
      if (sent >= options.chunks) {
        controller.close();
        return;
      }
      const text = options.chunkText ?? "x".repeat(options.chunkBytes);
      const chunk = encoder.encode(text);
      sent += 1;
      pulled.bytes += chunk.byteLength;
      controller.enqueue(chunk);
      if (sent >= options.chunks) {
        controller.close();
      }
    },
    cancel(): Promise<void> | undefined {
      cancels.count += 1;
      if (options.cancelNeverSettles) {
        return new Promise<void>(() => undefined);
      }
      if (options.cancelRejects) {
        return Promise.reject(new Error("stream cancel rejected"));
      }
      return undefined;
    },
  });
  const fakeFetch = async (): Promise<Response> => new Response(stream, { status });
  globalThis.fetch = fakeFetch as unknown as typeof globalThis.fetch;
  return { pulled, cancels };
}

async function post(): ReturnType<typeof postGuardianWebhook> {
  return await postGuardianWebhook({
    url: HOOK_URL,
    decision: DECISION,
    timeoutMs: TIMEOUT_MS,
  });
}

describe("postGuardianWebhook — response body release", () => {
  let realFetch: typeof globalThis.fetch;

  beforeEach(() => {
    realFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("cancels the unread body of a 2xx webhook reply", async () => {
    const probe = makeStreamFetch(200, { chunks: 4096, chunkBytes: 1024 });

    const outcome = await post();

    expect(outcome).toEqual({ ok: true, status: 200 });
    expect(probe.cancels.count).toBe(1);
  });

  test("reads at most a bounded prefix of a non-2xx error body, then cancels the rest", async () => {
    const probe = makeStreamFetch(500, { chunks: 4096, chunkBytes: 1024 });

    const outcome = await post();

    if (outcome.ok) {
      throw new Error(`expected a failed webhook outcome, got ${JSON.stringify(outcome)}`);
    }
    expect(outcome.status).toBe(500);
    expect(outcome.error).toBe("x".repeat(300));
    // Cap is 4 KiB; allow one extra 1 KiB chunk plus stream read-ahead.
    expect(probe.pulled.bytes).toBeLessThanOrEqual(8 * 1024);
    expect(probe.cancels.count).toBe(1);
  });

  test("a 200 reply whose cancel() rejects still returns ok", async () => {
    makeStreamFetch(200, { chunks: 1, chunkBytes: 1, cancelRejects: true });

    expect(await post()).toEqual({ ok: true, status: 200 });
  });

  test("a 200 reply whose cancel() never settles still returns ok promptly", async () => {
    const probe = makeStreamFetch(200, { chunks: 1, chunkBytes: 1, cancelNeverSettles: true });

    const timedOut = Symbol("timed out");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      post(),
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => {
          resolve(timedOut);
        }, 500);
      }),
    ]);
    clearTimeout(timer);

    expect(outcome).toEqual({ ok: true, status: 200 });
    expect(probe.cancels.count).toBe(1);
  });

  test("a 504 whose body starts with a zero-length chunk still reports the full error text", async () => {
    const probe = makeStreamFetch(504, {
      chunks: 1,
      chunkBytes: 7,
      chunkText: "timeout",
      leadingEmptyChunk: true,
    });

    const outcome = await post();

    expect(outcome).toEqual({ ok: false, status: 504, error: "timeout" });
    expect(probe.pulled.bytes).toBe(7);
  });

  test("a 503 with a five-byte error body returns that body and pulls no further", async () => {
    const probe = makeStreamFetch(503, {
      chunks: 1,
      chunkBytes: 5,
      chunkText: "nope!",
    });

    const outcome = await post();

    expect(outcome).toEqual({ ok: false, status: 503, error: "nope!" });
    expect(probe.pulled.bytes).toBe(5);
  });

  test("a 502 with an empty body falls back to the HTTP status summary", async () => {
    makeStreamFetch(502, { chunks: 0, chunkBytes: 1 });

    expect(await post()).toEqual({ ok: false, status: 502, error: "HTTP 502" });
  });
});
