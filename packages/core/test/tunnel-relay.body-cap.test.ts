// Part of #367
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import {
  __resetInsecureTunnelWarning,
  callViaTunnelRelay,
  type FetchLike,
} from "../src/tunnel-relay.js";
import * as relay from "../src/tunnel-relay.js";

const CAP = 16 * 1024 * 1024;
const ERR_CAP = 4096;
const MIB = 1024 * 1024;
const encoder = new TextEncoder();

interface PulledStream {
  stream: ReadableStream<Uint8Array>;
  pulls(): number;
  cancelled(): boolean;
}

function pulledStream(chunks: Uint8Array[]): PulledStream {
  let pullCount = 0;
  let wasCancelled = false;
  let nextIndex = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        pullCount += 1;
        const chunk = chunks[nextIndex];
        nextIndex += 1;
        if (chunk) {
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
      cancel(): void {
        wasCancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    pulls(): number {
      return pullCount;
    },
    cancelled(): boolean {
      return wasCancelled;
    },
  };
}

function splitChunks(bytes: Uint8Array, chunkSize: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.subarray(offset, offset + chunkSize));
  }
  return chunks;
}

function paddedEnvelope(totalBytes: number): { bytes: Uint8Array; resultLength: number } {
  const prefix = encoder.encode('{"type":"res","id":"x","result":"');
  const suffix = encoder.encode('"}');
  const resultLength = totalBytes - prefix.length - suffix.length;
  const bytes = new Uint8Array(totalBytes);
  bytes.set(prefix, 0);
  bytes.fill(0x61, prefix.length, prefix.length + resultLength);
  bytes.set(suffix, prefix.length + resultLength);
  return { bytes, resultLength };
}

function splitEnvelope(chunkSize: number, totalBytes: number): Uint8Array[] {
  return splitChunks(paddedEnvelope(totalBytes).bytes, chunkSize);
}

function callRelay(fetchImpl: FetchLike): Promise<unknown> {
  return callViaTunnelRelay({
    insecure: true,
    centralUrl: "https://c.example",
    nodeName: "n1",
    method: "fleetSnapshot",
    input: {},
    bearer: "tok",
    fetchImpl,
  });
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

function streamResponse(stream: ReadableStream<Uint8Array>, init?: ResponseInit): Response {
  return new Response(stream, init);
}

let restoreStderr: (() => void) | undefined;

beforeEach(() => {
  __resetInsecureTunnelWarning();
  const stderrSpy = spyOn(process.stderr, "write").mockImplementation(() => true);
  restoreStderr = (): void => {
    stderrSpy.mockRestore();
  };
});

afterEach(() => {
  restoreStderr?.();
  restoreStderr = undefined;
});

describe("callViaTunnelRelay response body caps", () => {
  test("rejects a streamed success body over the response cap and cancels it", async () => {
    const pulled = pulledStream(splitEnvelope(MIB, CAP + MIB));
    const error = await captureRejection(
      callRelay(() => Promise.resolve(streamResponse(pulled.stream, { status: 200 }))),
    );

    expect(error).toBeInstanceOf(Error);
    const tunnelError = error as Error & { code?: unknown };
    expect(tunnelError.code).toBe("tunnel-response-too-large");
    expect(tunnelError.message).toContain("16777216");
    expect(pulled.pulls()).toBeLessThanOrEqual(17);
    expect(pulled.cancelled()).toBe(true);
  });

  test("rejects a declared over-cap success body without pulling it", async () => {
    const envelope = encoder.encode('{"type":"res","id":"x","result":1}');
    const pulled = pulledStream([envelope]);
    const error = await captureRejection(
      callRelay(() =>
        Promise.resolve(
          streamResponse(pulled.stream, {
            status: 200,
            headers: { "content-length": String(CAP + 1) },
          }),
        ),
      ),
    );

    expect(error).toBeInstanceOf(Error);
    const tunnelError = error as Error & { code?: unknown };
    expect(tunnelError.code).toBe("tunnel-response-too-large");
    expect(pulled.pulls()).toBe(0);
    expect(pulled.cancelled()).toBe(true);
  });

  test("bounds non-ok response bodies and cancels the remainder", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x78);
    const pulled = pulledStream(Array.from({ length: 16 }, () => chunk));
    const error = await captureRejection(
      callRelay(() => Promise.resolve(streamResponse(pulled.stream, { status: 500 }))),
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    const prefix = "tunnel-relay 500: ";
    expect(message.startsWith(prefix)).toBe(true);
    expect(message.length).toBeLessThanOrEqual(prefix.length + ERR_CAP);
    expect(message).toBe(prefix + "x".repeat(ERR_CAP));
    expect(pulled.pulls()).toBeLessThanOrEqual(1 + Math.ceil(ERR_CAP / 65536));
    expect(pulled.cancelled()).toBe(true);
  });

  test("exports the response and error body cap constants", () => {
    expect((relay as Record<string, unknown>)["TUNNEL_RELAY_MAX_RESPONSE_BYTES"]).toBe(
      16 * 1024 * 1024,
    );
    expect((relay as Record<string, unknown>)["TUNNEL_RELAY_MAX_ERROR_BODY_BYTES"]).toBe(4096);
  });

  test("guard: resolves a valid success body exactly at the response cap", async () => {
    const { bytes, resultLength } = paddedEnvelope(CAP);
    const pulled = pulledStream(splitChunks(bytes, MIB));
    const result = await callRelay(() =>
      Promise.resolve(streamResponse(pulled.stream, { status: 200 })),
    );

    expect(bytes.length).toBe(CAP);
    expect(typeof result).toBe("string");
    expect((result as string).length).toBe(resultLength);
  });

  test("guard: decodes utf-8 split across chunk boundaries", async () => {
    const encoded = encoder.encode('{"type":"res","id":"x","result":"é"}');
    const splitIndex = encoded.indexOf(0xc3);
    expect(splitIndex).toBeGreaterThanOrEqual(0);
    const pulled = pulledStream([
      encoded.subarray(0, splitIndex + 1),
      encoded.subarray(splitIndex + 1),
    ]);
    const result = await callRelay(() =>
      Promise.resolve(streamResponse(pulled.stream, { status: 200 })),
    );

    expect(result).toBe("é");
  });

  test("guard: preserves envelope error messages and codes", async () => {
    const error = await captureRejection(
      callRelay(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ type: "res", id: "x", error: { code: "E_X", message: "nope" } }),
            { status: 200 },
          ),
        ),
      ),
    );

    expect(error).toBeInstanceOf(Error);
    const envelopeError = error as Error & { code?: unknown };
    expect(envelopeError.message).toBe("nope");
    expect(envelopeError.code).toBe("E_X");
  });

  test("guard: preserves non-ok body text and empty-body statusText", async () => {
    const bodyError = await captureRejection(
      callRelay(() => Promise.resolve(new Response("upstream boom", { status: 502 }))),
    );
    expect(bodyError).toBeInstanceOf(Error);
    expect((bodyError as Error).message).toBe("tunnel-relay 502: upstream boom");

    const emptyError = await captureRejection(
      callRelay(() =>
        Promise.resolve(new Response("", { status: 503, statusText: "Service Unavailable" })),
      ),
    );
    expect(emptyError).toBeInstanceOf(Error);
    expect((emptyError as Error).message).toBe("tunnel-relay 503: Service Unavailable");
  });
});
