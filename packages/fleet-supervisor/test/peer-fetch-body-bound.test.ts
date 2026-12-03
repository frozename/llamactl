import type { PeerNode } from "@llamactl/core/config/peers";

import { afterEach, describe, expect, test } from "bun:test";

import * as peerFetch from "../src/peer-fetch.js";

const CAP = 2 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const originalFetch = globalThis.fetch;

const peer: PeerNode = {
  id: "big-peer",
  endpoint: "https://127.0.0.1:7843",
  token: "peer-token",
};

function paddedSnapshotBody(totalBytes: number): string {
  const prefix =
    '{"kind":"fleet-snapshot","ts":"2026-05-25T17:00:00.000Z","node":"big","workloads":[],"pad":"';
  const suffix = '"}';
  const padLength = totalBytes - prefix.length - suffix.length;
  if (padLength < 0) throw new Error(`snapshot prefix exceeds ${String(totalBytes)} bytes`);
  const body = `${prefix}${"a".repeat(padLength)}${suffix}`;
  if (body.length !== totalBytes) {
    throw new Error(`snapshot is ${String(body.length)} bytes, expected ${String(totalBytes)}`);
  }
  return body;
}

function makeStream(totalBytes: number): {
  stream: ReadableStream<Uint8Array>;
  stats: { pulledBytes: number; cancelled: boolean };
} {
  const encoded = new TextEncoder().encode(paddedSnapshotBody(totalBytes));
  const stats = { pulledBytes: 0, cancelled: false };
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (offset >= encoded.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + CHUNK_BYTES, encoded.byteLength);
        const chunk = encoded.slice(offset, end);
        offset = end;
        stats.pulledBytes += chunk.byteLength;
        controller.enqueue(chunk);
        if (offset >= encoded.byteLength) controller.close();
      },
      cancel(): void {
        stats.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, stats };
}

async function rejection(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (err) {
    if (err instanceof Error) return err;
    throw err;
  }
  throw new Error("expected the peer fetch to reject");
}

function stubFetch(response: Response): void {
  globalThis.fetch = ((_input: Request | string | URL, _init?: RequestInit) =>
    Promise.resolve(response)) as typeof fetch;
}

function stalledResponse(init: RequestInit | undefined): Response {
  let errorStream: ((err: Error) => void) | undefined;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller): void {
        errorStream = (err): void => {
          controller.error(err);
        };
      },
      pull(): void {
        // Never enqueues: the body stalls until the abort signal errors it.
      },
    },
    { highWaterMark: 0 },
  );
  init?.signal?.addEventListener("abort", () => {
    errorStream?.(new Error("aborted"));
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("peer fetch body bound", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("a streamed peer snapshot over the byte cap is refused and not read to the end (#367)", async () => {
    const { stream, stats } = makeStream(8 * 1024 * 1024);
    stubFetch(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const call = peerFetch.createPeerFetch(peer)();

    expect((await rejection(call)).message).toMatch(/exceeded 2097152 bytes/);
    expect(stats.pulledBytes).toBeLessThanOrEqual(CAP + 2 * CHUNK_BYTES);
    expect(stats.cancelled).toBe(true);
  });

  test("a declared Content-Length over the cap is refused without reading the body (#367)", async () => {
    const { stream, stats } = makeStream(200);
    stubFetch(
      new Response(stream, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": String(3 * 1024 * 1024),
        },
      }),
    );

    const call = peerFetch.createPeerFetch(peer)();

    expect((await rejection(call)).message).toMatch(/declares 3145728 bytes/);
    expect(stats.pulledBytes).toBe(0);
  });

  test("a non-200 peer response is refused without buffering its body (#367)", async () => {
    const { stream, stats } = makeStream(8 * 1024 * 1024);
    stubFetch(
      new Response(stream, {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
    );

    const call = peerFetch.createPeerFetch(peer)();

    expect((await rejection(call)).message).toMatch(/^peer big-peer returned 503$/);
    expect(stats.pulledBytes).toBeLessThanOrEqual(CHUNK_BYTES);
  });

  test("the supervisor peer-fetch byte cap is exported (#367)", () => {
    const exportedCap = (peerFetch as unknown as Record<string, unknown>)[
      "PEER_FETCH_MAX_BODY_BYTES"
    ];
    expect(exportedCap).toBe(CAP);
  });

  test("a streamed peer snapshot under the byte cap is accepted", async () => {
    const { stream } = makeStream(CAP - 4 * 1024);
    stubFetch(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const snapshot = await peerFetch.createPeerFetch(peer)();

    expect(snapshot?.node).toBe("big");
  });

  test("a stalled 200 body still reports the timeout", async () => {
    globalThis.fetch = ((_input: Request | string | URL, init?: RequestInit) =>
      Promise.resolve(stalledResponse(init))) as typeof fetch;

    const call = peerFetch.createPeerFetch(peer, { timeoutMs: 20 })();

    expect((await rejection(call)).message).toMatch(
      /^peer big-peer snapshot timed out after 20ms$/,
    );
  });
});
