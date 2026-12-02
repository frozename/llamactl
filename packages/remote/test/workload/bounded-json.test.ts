// Part of #335 — pins readBoundedJson, the reader behind the Kapitsa status and model
// probes. The cap is cumulative across chunks (one oversized chunk and a hundred small
// ones both refuse), an ok status is required before any body byte is parsed, a null
// body and unparsable JSON are refusals rather than throws, and UTF-8 that straddles a
// chunk boundary decodes whole.
import { describe, expect, test } from "bun:test";

import { readBoundedJson } from "../../src/workload/bounded-json.js";

type BoundedJson = { ok: true; value: unknown } | { ok: false };

interface StreamedBody {
  response: Response;
  cancelled: () => boolean;
  drained: () => boolean;
}

/** Stream `chunks` as a response body, recording whether it was cancelled or fully read. */
function streamedBody(chunks: readonly Uint8Array[], status = 200): StreamedBody {
  const state = { cancelled: false, drained: false };
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller): void {
      const chunk = chunks[index];
      if (chunk === undefined) {
        state.drained = true;
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(chunk);
    },
    cancel(): void {
      state.cancelled = true;
    },
  });
  return {
    response: new Response(body, { status }),
    cancelled: (): boolean => state.cancelled,
    drained: (): boolean => state.drained,
  };
}

/** Split a payload into chunks of at most `chunkBytes`, cutting mid-codepoint when needed. */
function chunksOf(payload: string, chunkBytes: number): Uint8Array[] {
  const bytes = new TextEncoder().encode(payload);
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    const end = Math.min(offset + chunkBytes, bytes.byteLength);
    chunks.push(bytes.subarray(offset, end));
    offset = end;
  }
  return chunks;
}

/** A JSON object padded with ASCII so its UTF-8 length is exactly `totalBytes`. */
function paddedPayload(totalBytes: number): string {
  return `{"pad":"${"x".repeat(totalBytes - 10)}"}`;
}

/** Deliver `payload` as one chunk and report the reader's verdict against `maxBytes`. */
async function readSingleChunk(payload: string, maxBytes: number): Promise<BoundedJson> {
  const chunks: Uint8Array[] = [new TextEncoder().encode(payload)];
  return await readBoundedJson(streamedBody(chunks).response, maxBytes);
}

describe("readBoundedJson byte cap", () => {
  const cap = 64;

  test("parses a body under the cap", async () => {
    expect(await readSingleChunk('{"slots":4}', cap)).toEqual({ ok: true, value: { slots: 4 } });
  });

  test("accepts a body whose byte length is exactly the cap", async () => {
    const payload = paddedPayload(cap);
    expect(new TextEncoder().encode(payload).byteLength).toBe(cap);
    expect(await readSingleChunk(payload, cap)).toEqual({
      ok: true,
      value: { pad: "x".repeat(cap - 10) },
    });
  });

  test("refuses a single chunk one byte over the cap", async () => {
    expect(await readSingleChunk(paddedPayload(cap + 1), cap)).toEqual({ ok: false });
  });

  test("refuses chunks that are each under the cap but exceed it together", async () => {
    const body = streamedBody(chunksOf(paddedPayload(cap + 8), 12));
    expect(await readBoundedJson(body.response, cap)).toEqual({ ok: false });
    expect(body.drained()).toBe(false);
  });

  test("cancels the reader instead of draining an over-cap body", async () => {
    const body = streamedBody(chunksOf(paddedPayload(cap * 4), 8));
    expect(await readBoundedJson(body.response, cap)).toEqual({ ok: false });
    expect(body.cancelled()).toBe(true);
    expect(body.drained()).toBe(false);
  });

  test("refuses a complete JSON value followed by over-cap trailing bytes", async () => {
    // The under-cap prefix parses on its own, so stopping the read at the cap and
    // parsing what was buffered would wrongly accept it.
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [encoder.encode('{"slots":4}'), encoder.encode(" ".repeat(100))];
    const body = streamedBody(chunks);
    expect(await readBoundedJson(body.response, cap)).toEqual({ ok: false });
    expect(body.drained()).toBe(false);
  });

  test("refuses any chunked body when the cap is zero", async () => {
    const body = streamedBody(chunksOf('{"slots":4}', 2));
    expect(await readBoundedJson(body.response, 0)).toEqual({ ok: false });
  });
});

describe("readBoundedJson chunked UTF-8 decode", () => {
  const payload = '{"note":"café ☕ 日本語 ✓"}';

  test("reassembles multi-byte characters split across chunks", async () => {
    const body = streamedBody(chunksOf(payload, 5));
    expect(await readBoundedJson(body.response, 4096)).toEqual({
      ok: true,
      value: { note: "café ☕ 日本語 ✓" },
    });
  });

  test("reassembles a body delivered one byte at a time", async () => {
    const body = streamedBody(chunksOf(payload, 1));
    expect(await readBoundedJson(body.response, 4096)).toEqual({
      ok: true,
      value: { note: "café ☕ 日本語 ✓" },
    });
  });

  test("keeps a final multi-byte character split across the last chunk boundary", async () => {
    const bytes = new TextEncoder().encode(payload);
    // Cuts inside the trailing check mark: head ends on its first two bytes.
    const cut = bytes.byteLength - 3;
    const head: Uint8Array[] = [bytes.subarray(0, cut)];
    const tail: Uint8Array[] = [bytes.subarray(cut)];
    const body = streamedBody([...head, ...tail]);
    expect(await readBoundedJson(body.response, 4096)).toEqual({
      ok: true,
      value: { note: "café ☕ 日本語 ✓" },
    });
  });

  test("replaces an invalid byte in a non-final chunk instead of throwing", async () => {
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [
      encoder.encode('{"note":"a'),
      new Uint8Array([0xff]),
      encoder.encode('b"}'),
    ];
    const body = streamedBody(chunks);
    expect(await readBoundedJson(body.response, 4096)).toEqual({
      ok: true,
      value: { note: "a\uFFFDb" },
    });
  });

  test("accepts trailing whitespace after the JSON value", async () => {
    expect(await readSingleChunk('{"slots":4}\n\n', 64)).toEqual({ ok: true, value: { slots: 4 } });
  });
});

describe("readBoundedJson refusals", () => {
  test("refuses a non-ok response even when the body is valid JSON", async () => {
    const body = streamedBody(chunksOf('{"slots":4}', 4), 503);
    expect(await readBoundedJson(body.response, 64)).toEqual({ ok: false });
  });

  test("releases a non-ok body without draining it", async () => {
    const body = streamedBody(chunksOf(paddedPayload(4096), 16), 500);
    expect(await readBoundedJson(body.response, 64)).toEqual({ ok: false });
    expect(body.drained()).toBe(false);
    expect(body.cancelled()).toBe(true);
  });

  test("refuses a response with no body instead of throwing", async () => {
    expect(await readBoundedJson(new Response(null, { status: 200 }), 64)).toEqual({ ok: false });
  });

  test("refuses an empty body", async () => {
    expect(await readSingleChunk("", 64)).toEqual({ ok: false });
  });

  test("refuses malformed JSON instead of throwing", async () => {
    expect(await readSingleChunk('{"slots":', 64)).toEqual({ ok: false });
  });

  test("refuses a body that is not a single JSON value", async () => {
    expect(await readSingleChunk('{"slots":4}{"slots":5}', 64)).toEqual({ ok: false });
  });

  test("refuses trailing bytes that cut a multi-byte character in half", async () => {
    const bytes = new TextEncoder().encode('{"slots":4}');
    const trailing: Uint8Array[] = [bytes, new Uint8Array([0xc3])];
    expect(await readBoundedJson(streamedBody(trailing).response, 64)).toEqual({ ok: false });
  });

  test("returns the parsed value for a nested payload", async () => {
    const payload = '{"model":{"id":"m1","slots":2},"runs":[{"state":"completed"}]}';
    expect(await readSingleChunk(payload, 4096)).toEqual({
      ok: true,
      value: { model: { id: "m1", slots: 2 }, runs: [{ state: "completed" }] },
    });
  });
});
