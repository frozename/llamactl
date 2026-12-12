// Part of #367
import { describe, expect, test } from "bun:test";

import type {
  ChatCompleteInput,
  RagSearchInput,
  RagSearchResponse,
} from "../src/server/rag-chat-endpoint.js";

import * as ragChat from "../src/server/rag-chat-endpoint.js";

const CAP = 33_554_432;
const CHUNK = 1024 * 1024;

interface BodySource {
  stream: ReadableStream<Uint8Array>;
  pulledBytes: number;
  cancelled: boolean;
}

function makeBodySource(
  input: number | Uint8Array,
  opts: { chunkBytes?: number; failAfterChunks?: number } = {},
): BodySource {
  const totalBytes = typeof input === "number" ? input : input.byteLength;
  const bytes = typeof input === "number" ? undefined : input;
  const chunkBytes = opts.chunkBytes ?? CHUNK;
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
        const size = Math.min(chunkBytes, totalBytes - offset);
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

interface StubCaller {
  ragCalls: RagSearchInput[];
  chatCalls: ChatCompleteInput[];
  ragSearch: (input: RagSearchInput) => Promise<RagSearchResponse>;
  chatComplete: (input: ChatCompleteInput) => Promise<unknown>;
}

function makeStubCaller(): StubCaller {
  const ragCalls: RagSearchInput[] = [];
  const chatCalls: ChatCompleteInput[] = [];
  return {
    ragCalls,
    chatCalls,
    ragSearch: (input): Promise<RagSearchResponse> => {
      ragCalls.push(input);
      return Promise.resolve({ collection: "default", results: [] });
    },
    chatComplete: (input): Promise<unknown> => {
      chatCalls.push(input);
      return Promise.resolve({ id: "chatcmpl-stub" });
    },
  };
}

function makeRecordingFallback(): {
  called: () => boolean;
  bodyText: () => string | null;
  fallback: (req: Request) => Promise<Response>;
} {
  let called = false;
  let bodyText: string | null = null;
  return {
    called: () => called,
    bodyText: () => bodyText,
    fallback: async (req: Request): Promise<Response> => {
      called = true;
      bodyText = await req.text();
      return new Response("ok");
    },
  };
}

async function invokeHandler(
  req: Request,
  caller: StubCaller,
  recorder: ReturnType<typeof makeRecordingFallback>,
): Promise<Response> {
  return await ragChat.handleRagChatCompletions(req, {
    appRouter: {} as never,
    caller,
    fallback: recorder.fallback,
    log: () => undefined,
  });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  expect(predicate()).toBe(true);
}

async function errorBody(res: Response): Promise<{ type?: unknown; message?: unknown }> {
  const parsed = (await res.json()) as {
    error?: { type?: unknown; message?: unknown };
  };
  return parsed.error ?? {};
}

/** A valid plain chat JSON body padded with trailing whitespace to exactly `totalBytes`. */
function paddedChatBody(totalBytes: number): { bytes: Uint8Array; json: string } {
  const json = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
  const bytes = new Uint8Array(totalBytes).fill(0x20);
  bytes.set(new TextEncoder().encode(json), 0);
  return { bytes, json };
}

function overCapWhitespaceSource(): BodySource {
  const bytes = new Uint8Array(CAP + 2 * CHUNK).fill(0x20);
  return makeBodySource(bytes);
}

describe("#367 rag chat endpoint body cap", () => {
  test("(r1) exports the 32 MiB rag chat body cap", () => {
    const exported =
      "RAG_CHAT_MAX_BODY_BYTES" in ragChat ? ragChat.RAG_CHAT_MAX_BODY_BYTES : undefined;
    expect(exported).toBe(CAP);
  });

  test("(r2) a declared over-cap content-length is refused before the body is read", async () => {
    const source = makeBodySource(new TextEncoder().encode("{}"));
    const caller = makeStubCaller();
    const recorder = makeRecordingFallback();

    const res = await invokeHandler(
      streamedChatRequest(source, { contentLength: CAP + 1 }),
      caller,
      recorder,
    );

    expect(res.status).toBe(413);
    const error = await errorBody(res);
    expect(error.type).toBe("invalid_request_error");
    expect(source.pulledBytes).toBe(0);
    expect(recorder.called()).toBe(false);
    expect(caller.ragCalls).toHaveLength(0);
    expect(caller.chatCalls).toHaveLength(0);
  }, 10_000);

  test("(r3) an undeclared over-cap stream stops one chunk past the cap and cancels", async () => {
    const source = overCapWhitespaceSource();
    const caller = makeStubCaller();
    const recorder = makeRecordingFallback();

    const res = await invokeHandler(streamedChatRequest(source), caller, recorder);

    expect(res.status).toBe(413);
    const error = await errorBody(res);
    expect(error.type).toBe("invalid_request_error");
    expect(source.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
    await waitFor(() => source.cancelled);
    expect(recorder.called()).toBe(false);
    expect(caller.ragCalls).toHaveLength(0);
    expect(caller.chatCalls).toHaveLength(0);
  }, 10_000);

  test("(r4) an understated content-length does not bypass the running byte count", async () => {
    const source = overCapWhitespaceSource();
    const caller = makeStubCaller();
    const recorder = makeRecordingFallback();

    const res = await invokeHandler(
      streamedChatRequest(source, { contentLength: 16 }),
      caller,
      recorder,
    );

    expect(res.status).toBe(413);
    expect(source.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
    expect(recorder.called()).toBe(false);
  }, 10_000);

  test("(r5) an undeclared body exactly at the cap is forwarded whole", async () => {
    const { bytes, json } = paddedChatBody(CAP);
    const source = makeBodySource(bytes);
    const caller = makeStubCaller();
    const recorder = makeRecordingFallback();

    const res = await invokeHandler(streamedChatRequest(source), caller, recorder);

    expect(res.status).toBe(200);
    expect(source.pulledBytes).toBe(CAP);
    expect(recorder.called()).toBe(true);
    const forwarded = recorder.bodyText() ?? "";
    expect(forwarded.length).toBe(CAP);
    expect(forwarded.startsWith(json)).toBe(true);
  }, 20_000);

  test("(r6) cap plus one byte is refused with 413 and never forwarded", async () => {
    const { bytes } = paddedChatBody(CAP + 1);
    const source = makeBodySource(bytes);
    const caller = makeStubCaller();
    const recorder = makeRecordingFallback();

    const res = await invokeHandler(streamedChatRequest(source), caller, recorder);

    expect(res.status).toBe(413);
    const error = await errorBody(res);
    expect(error.type).toBe("invalid_request_error");
    expect(recorder.called()).toBe(false);
    expect(caller.ragCalls).toHaveLength(0);
    expect(caller.chatCalls).toHaveLength(0);
  }, 10_000);

  test("(r7) a declared content-length equal to the cap is accepted", async () => {
    const { bytes, json } = paddedChatBody(CAP);
    const source = makeBodySource(bytes);
    const caller = makeStubCaller();
    const recorder = makeRecordingFallback();

    const res = await invokeHandler(
      streamedChatRequest(source, { contentLength: CAP }),
      caller,
      recorder,
    );

    expect(res.status).toBe(200);
    expect(recorder.called()).toBe(true);
    const forwarded = recorder.bodyText() ?? "";
    expect(forwarded.length).toBe(CAP);
    expect(forwarded.startsWith(json)).toBe(true);
  }, 20_000);

  test("(g1) a multibyte plain body split across chunks reaches the fallback byte-identical", async () => {
    const json = JSON.stringify({
      model: "m",
      messages: [{ role: "user", content: "héllo 日本語" }],
    });
    const source = makeBodySource(new TextEncoder().encode(json), { chunkBytes: 3 });
    const caller = makeStubCaller();
    const recorder = makeRecordingFallback();

    const res = await invokeHandler(streamedChatRequest(source), caller, recorder);

    expect(res.status).toBe(200);
    expect(recorder.called()).toBe(true);
    expect(recorder.bodyText()).toBe(json);
  });

  test("(g2) a small streamed extension body calls chatComplete once", async () => {
    const json = JSON.stringify({
      via: "n1",
      model: "m",
      messages: [{ role: "user", content: "hello" }],
    });
    const source = makeBodySource(new TextEncoder().encode(json));
    const caller = makeStubCaller();
    const recorder = makeRecordingFallback();

    const res = await invokeHandler(streamedChatRequest(source), caller, recorder);

    expect(res.status).toBe(200);
    expect(caller.chatCalls).toHaveLength(1);
    expect(caller.ragCalls).toHaveLength(0);
    expect(recorder.called()).toBe(false);
  });

  test("(g3) a stream error while reading the body is a 400", async () => {
    const source = makeBodySource(2 * CHUNK, { failAfterChunks: 1 });
    const caller = makeStubCaller();
    const recorder = makeRecordingFallback();

    const res = await invokeHandler(streamedChatRequest(source), caller, recorder);

    expect(res.status).toBe(400);
    const error = await errorBody(res);
    expect(error.type).toBe("invalid_request_error");
    expect(typeof error.message).toBe("string");
    expect(String(error.message).startsWith("failed to read request body")).toBe(true);
    expect(recorder.called()).toBe(false);
  });
});
