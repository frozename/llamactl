// Part of #367
import { describe, expect, test } from "bun:test";

import * as chatAdmission from "../../src/server/chat-admission.js";

const CAP = 32 * 1024 * 1024;
const CHUNK = 1024 * 1024;

interface BodySource {
  stream: ReadableStream<Uint8Array>;
  pulledBytes: number;
  cancelled: boolean;
}

function makeBodySource(
  input: number | Uint8Array,
  opts: { failAfterChunks?: number } = {},
): BodySource {
  const totalBytes = typeof input === "number" ? input : input.byteLength;
  const bytes = typeof input === "number" ? undefined : input;
  const sharedChunk = new Uint8Array(CHUNK);
  const state = { pulledBytes: 0, cancelled: false };
  let offset = 0;
  let chunks = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (opts.failAfterChunks !== undefined && chunks >= opts.failAfterChunks) {
          controller.error(new Error("boom"));
          return;
        }
        if (offset >= totalBytes) {
          controller.close();
          return;
        }
        const size = Math.min(CHUNK, totalBytes - offset);
        const end = offset + size;
        const chunk =
          bytes !== undefined
            ? bytes.subarray(offset, end)
            : size === CHUNK
              ? sharedChunk
              : sharedChunk.subarray(0, size);
        controller.enqueue(chunk);
        offset = end;
        chunks += 1;
        state.pulledBytes += size;
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get pulledBytes(): number {
      return state.pulledBytes;
    },
    get cancelled(): boolean {
      return state.cancelled;
    },
  };
}

function streamedChatRequest(source: BodySource, opts: { contentLength?: number } = {}): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (opts.contentLength !== undefined) {
    headers.set("content-length", String(opts.contentLength));
  }
  const init = {
    method: "POST",
    body: source.stream,
    headers,
    duplex: "half",
  } as RequestInit;
  return new Request("http://agent.test/v1/chat/completions", init);
}

function recordingForward(): {
  forwarded: () => boolean;
  byteLength: () => number;
  text: () => string | null;
  bytes: () => Uint8Array | null;
  contentType: () => string | null;
  forward: (req: Request) => Promise<Response>;
} {
  let forwarded = false;
  let byteLength = -1;
  let text: string | null = null;
  let bytes: Uint8Array | null = null;
  let contentType: string | null = null;
  return {
    forwarded: () => forwarded,
    byteLength: () => byteLength,
    text: () => text,
    bytes: () => bytes,
    contentType: () => contentType,
    forward: async (req: Request): Promise<Response> => {
      forwarded = true;
      contentType = req.headers.get("content-type");
      const body = await req.arrayBuffer();
      byteLength = body.byteLength;
      bytes = new Uint8Array(body);
      text = new TextDecoder().decode(body);
      return new Response("ok");
    },
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  expect(predicate()).toBe(true);
}

async function errorBody(
  res: Response,
): Promise<{ code?: unknown; type?: unknown; message?: unknown }> {
  const parsed = (await res.json()) as {
    error?: { code?: unknown; type?: unknown; message?: unknown };
  };
  return parsed.error ?? {};
}

/** Deterministic pseudo-random bytes, so every chunk of a multi-chunk body differs. */
function patternBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = 0x9e3779b9;
  for (let i = 0; i < length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function productionAdmission(): ReturnType<typeof chatAdmission.createChatCompletionsAdmission> {
  return chatAdmission.createChatCompletionsAdmission({ maxExecutions: 1, maxQueued: 1 });
}

describe("#367 chat completions admission body cap", () => {
  test("(b1) exports the 32 MiB chat body cap", () => {
    expect("CHAT_MAX_QUEUED_BYTES" in chatAdmission).toBe(true);
    if ("CHAT_MAX_QUEUED_BYTES" in chatAdmission) {
      expect(chatAdmission.CHAT_MAX_QUEUED_BYTES).toBe(33_554_432);
    }
  });

  test("(b2) a declared over-cap content-length is refused before the body is read", async () => {
    const totalBytes = 40 * CHUNK;
    const source = makeBodySource(totalBytes);
    const admission = productionAdmission();
    const recorder = recordingForward();

    const res = await chatAdmission.admitChatCompletions(
      streamedChatRequest(source, { contentLength: totalBytes }),
      admission,
      recorder.forward,
    );

    expect(res.status).toBe(413);
    expect(res.headers.get("retry-after")).toBeNull();
    const error = await errorBody(res);
    expect(error.code).toBe("QueueBytesExceeded");
    expect(error.type).toBe("invalid_request_error");
    expect(recorder.forwarded()).toBe(false);
    expect(source.pulledBytes).toBe(0);
    expect(admission.snapshot().executing).toBe(0);
    expect(admission.snapshot().queued).toBe(0);
  }, 10_000);

  test("(b3) an undeclared over-cap stream stops one chunk past the cap and cancels", async () => {
    const source = makeBodySource(40 * CHUNK);
    const admission = productionAdmission();
    const recorder = recordingForward();

    const res = await chatAdmission.admitChatCompletions(
      streamedChatRequest(source),
      admission,
      recorder.forward,
    );

    expect(res.status).toBe(413);
    const error = await errorBody(res);
    expect(error.code).toBe("QueueBytesExceeded");
    expect(recorder.forwarded()).toBe(false);
    expect(source.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
    expect(source.cancelled).toBe(true);
  }, 10_000);

  test("(b4) an understated content-length does not bypass the running byte count", async () => {
    const source = makeBodySource(40 * CHUNK);
    const admission = productionAdmission();
    const recorder = recordingForward();

    const res = await chatAdmission.admitChatCompletions(
      streamedChatRequest(source, { contentLength: 1024 }),
      admission,
      recorder.forward,
    );

    expect(res.status).toBe(413);
    const error = await errorBody(res);
    expect(error.code).toBe("QueueBytesExceeded");
    expect(recorder.forwarded()).toBe(false);
    expect(source.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
    expect(source.cancelled).toBe(true);
  }, 10_000);

  test("(g1) an undeclared body exactly at the cap is forwarded and releases its slot", async () => {
    const source = makeBodySource(CAP);
    const admission = productionAdmission();
    const recorder = recordingForward();

    const res = await chatAdmission.admitChatCompletions(
      streamedChatRequest(source),
      admission,
      recorder.forward,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(recorder.byteLength()).toBe(CAP);
    await waitFor(() => admission.snapshot().executing === 0);
  }, 10_000);

  test("(g2) cap plus one byte is refused and never forwarded", async () => {
    const source = makeBodySource(CAP + 1);
    const admission = productionAdmission();
    const recorder = recordingForward();

    const res = await chatAdmission.admitChatCompletions(
      streamedChatRequest(source),
      admission,
      recorder.forward,
    );

    expect(res.status).toBe(413);
    const error = await errorBody(res);
    expect(error.code).toBe("QueueBytesExceeded");
    expect(recorder.forwarded()).toBe(false);
  }, 10_000);

  test("(g3) a small declared JSON chat body is forwarded byte-identical", async () => {
    const json = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
    const payload = new TextEncoder().encode(json);
    const source = makeBodySource(payload);
    const admission = productionAdmission();
    const recorder = recordingForward();

    const res = await chatAdmission.admitChatCompletions(
      streamedChatRequest(source, { contentLength: payload.byteLength }),
      admission,
      recorder.forward,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(recorder.forwarded()).toBe(true);
    expect(recorder.byteLength()).toBe(payload.byteLength);
    expect(recorder.text()).toBe(json);
    expect(recorder.contentType()).toBe("application/json");
    await waitFor(() => admission.snapshot().executing === 0);
  });

  test("(g5) a multi-chunk body with distinct chunks is forwarded byte-identical", async () => {
    // Five full chunks plus a ragged tail, each chunk with its own content, so a
    // reassembly that misplaces any chunk changes the forwarded bytes.
    const payload = patternBytes(5 * CHUNK + 4_321);
    const chunkHashes = new Set<string>();
    for (let start = 0; start < payload.byteLength; start += CHUNK) {
      chunkHashes.add(sha256Hex(payload.subarray(start, start + CHUNK)));
    }
    expect(chunkHashes.size).toBe(6);

    const source = makeBodySource(payload);
    const admission = productionAdmission();
    const recorder = recordingForward();

    const res = await chatAdmission.admitChatCompletions(
      streamedChatRequest(source),
      admission,
      recorder.forward,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(source.pulledBytes).toBe(payload.byteLength);
    const forwarded = recorder.bytes();
    expect(forwarded).not.toBeNull();
    expect(forwarded?.byteLength).toBe(payload.byteLength);
    expect(sha256Hex(forwarded ?? new Uint8Array(0))).toBe(sha256Hex(payload));
    await waitFor(() => admission.snapshot().executing === 0);
  }, 10_000);

  test("(g4) a stream error while reading the body is a 400 and never forwarded", async () => {
    const source = makeBodySource(2 * CHUNK, { failAfterChunks: 1 });
    const admission = productionAdmission();
    const recorder = recordingForward();

    const res = await chatAdmission.admitChatCompletions(
      streamedChatRequest(source),
      admission,
      recorder.forward,
    );

    expect(res.status).toBe(400);
    const error = await errorBody(res);
    expect(error.message).toBe("failed to read chat request body");
    expect(recorder.forwarded()).toBe(false);
  });
});
