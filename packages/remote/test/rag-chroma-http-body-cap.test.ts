// Part of #367
import { describe, expect, test } from "bun:test";

import * as chromaHttp from "../src/rag/chroma/http-client.js";
import { HttpChromaClient } from "../src/rag/chroma/index.js";
import { RagError } from "../src/rag/errors.js";

const MAX_RESPONSE_BYTES = 33_554_432;
const MAX_ERROR_BYTES = 65_536;
const ONE_MIB = 1_048_576;
const SIXTEEN_KIB = 16_384;

interface CountingBody {
  stream: ReadableStream<Uint8Array>;
  pulled: number;
  cancelled: boolean;
}

function countingBody(totalBytes: number, chunkBytes: number, bytes?: Uint8Array): CountingBody {
  const state = { pulled: 0, cancelled: false };
  const repeatedX = new Uint8Array(chunkBytes).fill(0x78);
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (offset >= totalBytes) {
          controller.close();
          return;
        }
        const size = Math.min(chunkBytes, totalBytes - offset);
        const end = offset + size;
        const chunk =
          bytes !== undefined
            ? bytes.subarray(offset, end)
            : size === chunkBytes
              ? repeatedX
              : repeatedX.subarray(0, size);
        controller.enqueue(chunk);
        offset = end;
        state.pulled += size;
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get pulled(): number {
      return state.pulled;
    },
    get cancelled(): boolean {
      return state.cancelled;
    },
  };
}

function paddedJsonBytes(json: string, totalBytes: number): Uint8Array {
  const bytes = new Uint8Array(totalBytes).fill(0x20);
  bytes.set(new TextEncoder().encode(json), 0);
  return bytes;
}

function paddedJsonArrayBytes(totalBytes: number): Uint8Array {
  const encoder = new TextEncoder();
  const prefix = '[{"id":"a","name":"b"},';
  const suffix = '{"id":"z","name":"z"}]';
  const bytes = new Uint8Array(totalBytes).fill(0x20);
  bytes.set(encoder.encode(prefix), 0);
  bytes.set(encoder.encode(suffix), totalBytes - encoder.encode(suffix).byteLength);
  return bytes;
}

function fakeFetchWith(response: () => Response): typeof fetch {
  return (() => Promise.resolve(response())) as unknown as typeof fetch;
}

function clientFor(response: () => Response): HttpChromaClient {
  return new HttpChromaClient({
    baseUrl: "http://chroma.invalid",
    fetch: fakeFetchWith(response),
  });
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

async function expectRagRejection(promise: Promise<unknown>): Promise<RagError> {
  const error = await captureRejection(promise);
  expect(error).toBeInstanceOf(RagError);
  if (!(error instanceof RagError)) throw new Error("unreachable");
  return error;
}

describe("#367 chroma http response body caps", () => {
  test("exports the caps", () => {
    const maxResponse =
      "CHROMA_HTTP_MAX_RESPONSE_BYTES" in chromaHttp
        ? chromaHttp.CHROMA_HTTP_MAX_RESPONSE_BYTES
        : undefined;
    const maxError =
      "CHROMA_HTTP_MAX_ERROR_BYTES" in chromaHttp
        ? chromaHttp.CHROMA_HTTP_MAX_ERROR_BYTES
        : undefined;
    expect(maxResponse).toBe(MAX_RESPONSE_BYTES);
    expect(maxError).toBe(MAX_ERROR_BYTES);
  }, 20_000);

  test("listCollections refuses a streamed 2xx body past 32 MiB", async () => {
    const bytes = paddedJsonArrayBytes(40 * ONE_MIB);
    const body = countingBody(bytes.byteLength, ONE_MIB, bytes);
    const client = clientFor(
      () =>
        new Response(body.stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const error = await expectRagRejection(client.listCollections());

    expect(error.code).toBe("invalid-response");
    expect(error.message).toContain("exceeds");
    expect(error.message).toContain("33554432");
    expect(body.pulled).toBeLessThanOrEqual(MAX_RESPONSE_BYTES + ONE_MIB);
    expect(body.cancelled).toBe(true);
  }, 20_000);

  test("refuses an over-cap declared content-length unread", async () => {
    const bytes = paddedJsonBytes('{"ids":[[]]}', 64);
    const body = countingBody(bytes.byteLength, 16, bytes);
    const client = clientFor(
      () =>
        new Response(body.stream, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": "999999999",
          },
        }),
    );

    const error = await expectRagRejection(client.query("id", { query_embeddings: [[0]] }));

    expect(error.code).toBe("invalid-response");
    expect(body.pulled).toBeLessThanOrEqual(16);
    expect(body.cancelled).toBe(true);
  }, 20_000);

  test("error snippet reads at most 64 KiB of a non-OK body", async () => {
    const body = countingBody(10 * ONE_MIB, SIXTEEN_KIB);
    const client = clientFor(
      () =>
        new Response(body.stream, {
          status: 500,
          headers: { "content-type": "text/plain" },
        }),
    );

    const error = await expectRagRejection(client.listCollections());

    expect(error.code).toBe("connect-failed");
    expect(error.message.startsWith("chroma http: GET ")).toBe(true);
    expect(error.message).toContain("→ 500");
    expect(body.pulled).toBeLessThanOrEqual(MAX_ERROR_BYTES + SIXTEEN_KIB);
    expect(body.cancelled).toBe(true);
  }, 20_000);

  test("heartbeat releases its body", async () => {
    const okBody = countingBody(128, 16);
    const okClient = clientFor(
      () =>
        new Response(okBody.stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    await okClient.heartbeat();
    expect(okBody.cancelled).toBe(true);

    const failedBody = countingBody(128, 16);
    const failedClient = clientFor(
      () =>
        new Response(failedBody.stream, {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
    );
    const error = await expectRagRejection(failedClient.heartbeat());

    expect(error.code).toBe("connect-failed");
    expect(failedBody.cancelled).toBe(true);
  }, 20_000);

  test("keeps small error envelopes and valid 2xx bodies readable", async () => {
    const envelopeBytes = paddedJsonBytes('{"error":"ChromaError","message":"boom"}', 256);
    const envelopeBody = countingBody(envelopeBytes.byteLength, 64, envelopeBytes);
    const errorClient = clientFor(
      () =>
        new Response(envelopeBody.stream, {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    );

    const error = await expectRagRejection(errorClient.listCollections());

    expect(error.code).toBe("tool-error");
    expect(error.message).toContain("ChromaError: boom");

    const validBytes = paddedJsonBytes('[{"id":"a","name":"b"}]', 256);
    const validBody = countingBody(validBytes.byteLength, 64, validBytes);
    const validClient = clientFor(
      () =>
        new Response(validBody.stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const collections = await validClient.listCollections();
    expect(collections).toEqual([{ id: "a", name: "b" }]);
  }, 20_000);
});
