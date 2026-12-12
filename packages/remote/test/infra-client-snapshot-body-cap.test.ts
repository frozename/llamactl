import { afterEach, describe, expect, test } from "bun:test";

import * as infraClientModule from "../src/client/infra-client.js";
import { PEER_SNAPSHOT_MAX_BODY_BYTES } from "../src/server/peer-snapshot-poller.js";

const CAP = 2 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const originalFetch = globalThis.fetch;
const peer = { id: "mac-mini", endpoint: "https://127.0.0.1:7843", token: "peer-token" };
const pollOptions = { timeoutMs: 30, pollIntervalMs: 5 };

interface MeteredResponseOptions {
  status?: number;
  headers?: Record<string, string>;
}

function paddedSnapshot(totalBytes: number): Uint8Array {
  const withoutPad = {
    node_mem: { free_mb: 1024, inactive_mb: 2048 },
    workloads: [
      {
        models: ["granite-mini-3b"],
        endpoint: "http://127.0.0.1:8086",
        reachable: true,
        revision: "rev-1",
      },
    ],
    pad: "",
  };
  const encoder = new TextEncoder();
  const emptyPadBytes = encoder.encode(JSON.stringify(withoutPad)).byteLength;
  const padLength = totalBytes - emptyPadBytes;
  if (padLength < 0) throw new Error(`snapshot prefix already exceeds ${String(totalBytes)} bytes`);
  const bytes = encoder.encode(JSON.stringify({ ...withoutPad, pad: "x".repeat(padLength) }));
  if (bytes.byteLength !== totalBytes) {
    throw new Error(
      `snapshot is ${String(bytes.byteLength)} bytes, expected ${String(totalBytes)}`,
    );
  }
  return bytes;
}

function meteredResponse(
  bytes: Uint8Array,
  opts: MeteredResponseOptions = {},
): { response: Response; pulled: () => number; cancelled: () => boolean } {
  let offset = 0;
  let pulledBytes = 0;
  let cancelCalled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + CHUNK_BYTES, bytes.byteLength);
        const chunk = bytes.subarray(offset, end);
        offset = end;
        controller.enqueue(chunk);
        pulledBytes += chunk.byteLength;
      },
      cancel(): void {
        cancelCalled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    response: new Response(body, {
      status: opts.status ?? 200,
      headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    }),
    pulled(): number {
      return pulledBytes;
    },
    cancelled(): boolean {
      return cancelCalled;
    },
  };
}

type Metered = ReturnType<typeof meteredResponse>;

function stubMeteredFetch(
  bytes: Uint8Array,
  opts: MeteredResponseOptions = {},
): { meters: Metered[] } {
  const meters: Metered[] = [];
  globalThis.fetch = ((_input: Request | string | URL, _init?: RequestInit) => {
    const metered = meteredResponse(bytes, opts);
    meters.push(metered);
    return Promise.resolve(metered.response);
  }) as typeof fetch;
  return { meters };
}

describe("infra client snapshot body cap", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("a healthy-shaped snapshot one byte over the cap resolves to timeout (#367)", async () => {
    stubMeteredFetch(paddedSnapshot(CAP + 1));

    const outcome = await infraClientModule
      .makeInfraClient(peer)
      .pollHealth(pollOptions)
      .then(
        (value) => value,
        (error: unknown) => error,
      );

    expect(outcome).toBe("timeout");
  });

  test("an oversized streamed health snapshot is capped and cancelled (#367)", async () => {
    const { meters } = stubMeteredFetch(paddedSnapshot(16 * 1024 * 1024));

    await infraClientModule
      .makeInfraClient(peer)
      .pollHealth(pollOptions)
      .then(
        (value) => value,
        (error: unknown) => error,
      );

    expect(meters.length).toBeGreaterThan(0);
    for (const meter of meters) {
      expect(meter.pulled()).toBeLessThanOrEqual(CAP + CHUNK_BYTES);
      expect(meter.cancelled()).toBe(true);
    }
  });

  test("a healthy-shaped snapshot exactly at the cap resolves to healthy", async () => {
    stubMeteredFetch(paddedSnapshot(CAP));

    const outcome = await infraClientModule
      .makeInfraClient(peer)
      .pollHealth(pollOptions)
      .then(
        (value) => value,
        (error: unknown) => error,
      );

    expect(outcome).toBe("healthy");
  });

  test("a snapshot without a workloads array resolves to timeout (#367)", async () => {
    stubMeteredFetch(new TextEncoder().encode(JSON.stringify({})));

    const outcome = await infraClientModule
      .makeInfraClient(peer)
      .pollHealth(pollOptions)
      .then(
        (value) => value,
        (error: unknown) => error,
      );

    expect(outcome).toBe("timeout");
  });

  test("a non-OK health snapshot rejects and cancels the response body (#367)", async () => {
    const { meters } = stubMeteredFetch(
      new TextEncoder().encode(JSON.stringify({ error: "unavailable" })),
      { status: 503 },
    );

    const outcome = await infraClientModule
      .makeInfraClient(peer)
      .pollHealth(pollOptions)
      .then(
        (value) => value,
        (error: unknown) => error,
      );

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain("peer mac-mini returned 503");
    expect(meters.length).toBeGreaterThan(0);
    for (const meter of meters) {
      expect(meter.cancelled()).toBe(true);
    }
  });

  for (const status of [401, 404]) {
    test(`a ${String(status)} health snapshot rejects and cancels the response body (#367)`, async () => {
      const { meters } = stubMeteredFetch(
        new TextEncoder().encode(JSON.stringify({ error: "denied" })),
        { status },
      );

      const outcome = await infraClientModule
        .makeInfraClient(peer)
        .pollHealth(pollOptions)
        .then(
          (value) => value,
          (error: unknown) => error,
        );

      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain(`peer mac-mini returned ${String(status)}`);
      expect(meters.length).toBeGreaterThan(0);
      for (const meter of meters) {
        expect(meter.cancelled()).toBe(true);
      }
    });
  }

  test("a 204 health snapshot resolves to timeout and cancels the response body (#367)", async () => {
    const { meters } = stubMeteredFetch(
      new TextEncoder().encode(JSON.stringify({ workloads: [] })),
      { status: 204 },
    );

    const outcome = await infraClientModule
      .makeInfraClient(peer)
      .pollHealth(pollOptions)
      .then(
        (value) => value,
        (error: unknown) => error,
      );

    expect(outcome).toBe("timeout");
    expect(meters.length).toBeGreaterThan(0);
    for (const meter of meters) {
      expect(meter.cancelled()).toBe(true);
    }
  });

  test("the infra health snapshot byte cap is exported and matches the peer snapshot cap", () => {
    const exportedCap = Reflect.get(infraClientModule, "INFRA_HEALTH_SNAPSHOT_MAX_BODY_BYTES");

    expect(exportedCap).toBe(CAP);
    expect(exportedCap).toBe(PEER_SNAPSHOT_MAX_BODY_BYTES);
  });
});
