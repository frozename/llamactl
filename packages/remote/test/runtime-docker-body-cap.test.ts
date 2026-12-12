import { describe, expect, test } from "bun:test";

import { DockerBackend } from "../src/runtime/docker/backend.js";
import {
  createDockerClient,
  drainNdjson,
  failWith,
  parseJsonOrThrow,
} from "../src/runtime/docker/client.js";
import { RuntimeError } from "../src/runtime/errors.js";

const SOCKET = "/tmp/llamactl-test-docker.sock";
const ERROR_BODY_CAP_BYTES = 64 * 1024;
const JSON_BODY_CAP_BYTES = 16 * 1024 * 1024;
const NDJSON_LINE_CAP_BYTES = 1024 * 1024;

type TrackedStream = ReadableStream<Uint8Array> & {
  readonly pulledBytes: number;
  readonly cancelled: boolean;
};

function withTracking(
  stream: ReadableStream<Uint8Array>,
  state: { pulledBytes: number; cancelled: boolean },
): TrackedStream {
  const tracked = stream as TrackedStream;
  Object.defineProperty(tracked, "pulledBytes", {
    get: (): number => state.pulledBytes,
  });
  Object.defineProperty(tracked, "cancelled", {
    get: (): boolean => state.cancelled,
  });
  return tracked;
}

function trackedStream(chunkBytes: number, totalBytes: number, fill: string): TrackedStream {
  const state = { pulledBytes: 0, cancelled: false };
  const byte = fill.charCodeAt(0);
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (state.pulledBytes >= totalBytes) {
          controller.close();
          return;
        }
        const size = Math.min(chunkBytes, totalBytes - state.pulledBytes);
        controller.enqueue(new Uint8Array(size).fill(byte));
        state.pulledBytes += size;
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return withTracking(stream, state);
}

function continuingStream(prefix: string, chunkBytes: number, fill: string): TrackedStream {
  const prefixBytes = new TextEncoder().encode(prefix);
  const totalBytes = prefixBytes.length + chunkBytes * 2;
  const state = { pulledBytes: 0, cancelled: false };
  const byte = fill.charCodeAt(0);
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (state.pulledBytes >= totalBytes) {
          controller.close();
          return;
        }
        const size = Math.min(chunkBytes, totalBytes - state.pulledBytes);
        const chunk = new Uint8Array(size).fill(byte);
        if (state.pulledBytes < prefixBytes.length) {
          const head = prefixBytes.subarray(
            state.pulledBytes,
            Math.min(prefixBytes.length, state.pulledBytes + size),
          );
          chunk.set(head);
        }
        controller.enqueue(chunk);
        state.pulledBytes += size;
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return withTracking(stream, state);
}

function withPreconnect(
  impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  (impl as unknown as { preconnect: (url: string) => void }).preconnect = (): undefined =>
    undefined;
  return impl as unknown as typeof fetch;
}

async function captureRejection(promise: PromiseLike<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err;
  }
}

function asRuntimeError(err: unknown): RuntimeError {
  expect(err).toBeInstanceOf(RuntimeError);
  return err as RuntimeError;
}

describe("docker response body caps", () => {
  test("failWith reads at most 64 KiB of an error body and cancels the remainder", async () => {
    const chunkBytes = 64 * 1024;
    const body = trackedStream(chunkBytes, 4 * 1024 * 1024, "x");
    const err = await failWith("create-failed", new Response(body, { status: 500 }), "create svc");
    expect(err).toBeInstanceOf(RuntimeError);
    expect(err.code).toBe("create-failed");
    const marker = "failed (HTTP 500): ";
    expect(err.message).toContain(marker);
    const bodyText = err.message.slice(err.message.indexOf(marker) + marker.length);
    expect(bodyText.length).toBeLessThanOrEqual(300);
    expect(body.cancelled).toBe(true);
    expect(body.pulledBytes).toBeLessThanOrEqual(ERROR_BODY_CAP_BYTES + chunkBytes);
  });

  test("parseJsonOrThrow refuses a 2xx body over 16 MiB and cancels the remainder", async () => {
    const chunkBytes = 1024 * 1024;
    const body = trackedStream(chunkBytes, JSON_BODY_CAP_BYTES + chunkBytes, "x");
    const err = asRuntimeError(
      await captureRejection(
        parseJsonOrThrow(new Response(body, { status: 200 }), "create-failed", "create svc"),
      ),
    );
    expect(err.code).toBe("create-failed");
    expect(err.message).toMatch(/exceeds 16777216 bytes/);
    expect(err.message).toContain("create svc");
    expect(body.cancelled).toBe(true);
  });

  test("parseJsonOrThrow refuses a declared Content-Length over 16 MiB before reading", async () => {
    const body = trackedStream(1024 * 1024, JSON_BODY_CAP_BYTES + 1, "x");
    const res = new Response(body, {
      status: 200,
      headers: { "content-length": String(JSON_BODY_CAP_BYTES + 1) },
    });
    const err = asRuntimeError(
      await captureRejection(parseJsonOrThrow(res, "create-failed", "create svc")),
    );
    expect(err.code).toBe("create-failed");
    expect(err.message).toMatch(/exceeds 16777216 bytes/);
    expect(body.cancelled).toBe(true);
    expect(body.pulledBytes).toBe(0);
  });

  test("parseJsonOrThrow still parses a 2xx body under the cap", async () => {
    const res = new Response('{"Id":"abc"}', { status: 200 });
    expect(await parseJsonOrThrow<{ Id: string }>(res, "create-failed", "create svc")).toEqual({
      Id: "abc",
    });
  });

  test("drainNdjson refuses one NDJSON line over 1 MiB and cancels the remainder", async () => {
    const body = trackedStream(64 * 1024, 2 * NDJSON_LINE_CAP_BYTES, "a");
    const err = asRuntimeError(
      await captureRejection(
        drainNdjson(new Response(body, { status: 200 }), "image-pull-failed", "pull image"),
      ),
    );
    expect(err.code).toBe("image-pull-failed");
    expect(err.message).toContain("pull image");
    expect(err.message).toMatch(/exceeds 1048576 bytes/);
    expect(body.cancelled).toBe(true);
  });

  test("drainNdjson cancels the stream when a mid-stream error line rejects", async () => {
    const body = continuingStream('{"status":"a"}\n{"error":"boom"}\n', 64 * 1024, "a");
    const err = asRuntimeError(
      await captureRejection(
        drainNdjson(new Response(body, { status: 200 }), "image-pull-failed", "pull image"),
      ),
    );
    expect(err.code).toBe("image-pull-failed");
    expect(err.message).toContain("boom");
    expect(body.cancelled).toBe(true);
  });

  test("drainNdjson keepLines false drops progress lines but still rejects error lines", async () => {
    const progress = new Response('{"status":"a"}\n{"status":"b"}\n', { status: 200 });
    expect(
      await drainNdjson(progress, "image-pull-failed", "pull image", {
        keepLines: false,
      }),
    ).toEqual([]);

    const err = asRuntimeError(
      await captureRejection(
        drainNdjson(
          new Response('{"error":"x"}\n', { status: 200 }),
          "image-pull-failed",
          "pull image",
          { keepLines: false },
        ),
      ),
    );
    expect(err.code).toBe("image-pull-failed");
    expect(err.message).toContain("x");
  });

  test("DockerBackend pullImage does not retain image-pull progress lines", async () => {
    // Every parsed progress object is tracked through a WeakRef. The
    // stream forces a full GC after the last progress line, while
    // drainNdjson is still awaiting the next chunk: a retained `lines`
    // array would keep every object reachable at that point.
    const progressLines = 200;
    const refs: WeakRef<object>[] = [];
    let aliveAtEnd = -1;
    const encoder = new TextEncoder();
    let emitted = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller): void {
          if (emitted < progressLines) {
            controller.enqueue(
              encoder.encode(`${JSON.stringify({ status: "Downloading", id: String(emitted) })}\n`),
            );
            emitted += 1;
            return;
          }
          Bun.gc(true);
          aliveAtEnd = refs.filter((ref) => ref.deref() !== undefined).length;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const seen: string[] = [];
    const pullFetch = withPreconnect((input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seen.push(url);
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    const backend = new DockerBackend({ socketPath: SOCKET, fetch: pullFetch });

    const realParse = JSON.parse;
    JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]): unknown => {
      const parsed: unknown = realParse(text, reviver);
      if (typeof parsed === "object" && parsed !== null) refs.push(new WeakRef(parsed));
      return parsed;
    }) as typeof JSON.parse;
    try {
      await backend.pullImage({ repository: "example/progress", tag: "latest" });
    } finally {
      JSON.parse = realParse;
    }

    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("/images/create");
    expect(refs).toHaveLength(progressLines);
    expect(aliveAtEnd).toBeGreaterThanOrEqual(0);
    // Conservative stack scanning may pin a handful; a kept array pins all.
    expect(aliveAtEnd).toBeLessThan(progressLines / 4);
  });

  test("DockerBackend ping releases the response body instead of draining it", async () => {
    const chunkBytes = 64 * 1024;
    const body = trackedStream(chunkBytes, 256 * 1024, "O");
    const pingFetch = withPreconnect(() => Promise.resolve(new Response(body, { status: 200 })));
    const client = createDockerClient({ socketPath: SOCKET, fetch: pingFetch });
    const backend = new DockerBackend({ socketPath: client.socketPath, fetch: pingFetch });
    await backend.ping();
    expect(body.cancelled).toBe(true);
    expect(body.pulledBytes).toBeLessThanOrEqual(chunkBytes);
  });
});
