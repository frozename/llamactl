// Part of #335 — pins readChatInputTokens, the reader that turns a counted-chat
// reply into a verified input_tokens figure. The 4096-byte cap is cumulative
// across chunks and is enforced before the status check, a rejection cancels the
// reader, only status 200 counts, and only a positive safe integer input_tokens
// on a JSON object is accepted.
import { describe, expect, test } from "bun:test";

import { readChatInputTokens } from "../../src/residency/owner-chat-input-tokens.js";

const CAP_BYTES = 4096;

interface CountReply {
  response: Response;
  cancelled: () => boolean;
  drained: () => boolean;
}

/** Stream a count reply in fixed-size chunks, recording cancellation and full drain. */
function countReply(
  payload: string,
  opts: { status?: number; chunkBytes?: number } = {},
): CountReply {
  const bytes = new TextEncoder().encode(payload);
  const chunkBytes = opts.chunkBytes ?? bytes.byteLength;
  const state = { cancelled: false, drained: false };
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (offset >= bytes.byteLength) {
          state.drained = true;
          controller.close();
          return;
        }
        const end = Math.min(offset + chunkBytes, bytes.byteLength);
        controller.enqueue(bytes.subarray(offset, end));
        offset = end;
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    response: new Response(stream, { status: opts.status ?? 200 }),
    cancelled: () => state.cancelled,
    drained: () => state.drained,
  };
}

/** A JSON count reply padded with ASCII so its UTF-8 length is exactly `totalBytes`. */
function paddedCountPayload(inputTokens: number, totalBytes: number): string {
  const head = `{"input_tokens":${String(inputTokens)},"pad":"`;
  const pad = "x".repeat(totalBytes - head.length - 2);
  return `${head}${pad}"}`;
}

async function tokensFor(payload: string): Promise<number | undefined> {
  return await readChatInputTokens(countReply(payload).response);
}

interface ReadOutcome {
  tokens: number | undefined;
  message: string | undefined;
}

/** Capture both settle paths, so every broken rule surfaces as an assertion mismatch. */
async function readOutcome(response: Response): Promise<ReadOutcome> {
  try {
    return { tokens: await readChatInputTokens(response), message: undefined };
  } catch (error) {
    return {
      tokens: undefined,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

describe("readChatInputTokens response cap", () => {
  test("rejects once the body grows past the cap across many chunks", async () => {
    const reply = countReply(paddedCountPayload(11, CAP_BYTES * 2), { chunkBytes: 512 });
    expect((await readOutcome(reply.response)).message).toBe("CountResponseTooLarge");
  });

  test("cancels the reader when the cap rejects the reply", async () => {
    const reply = countReply(paddedCountPayload(11, CAP_BYTES * 2), { chunkBytes: 512 });
    expect((await readOutcome(reply.response)).message).toBe("CountResponseTooLarge");
    await Bun.sleep(0);
    expect(reply.cancelled()).toBe(true);
  });

  test("applies the cap before the status check", async () => {
    const reply = countReply(paddedCountPayload(11, CAP_BYTES * 2), {
      status: 503,
      chunkBytes: 512,
    });
    expect((await readOutcome(reply.response)).message).toBe("CountResponseTooLarge");
    await Bun.sleep(0);
    expect(reply.cancelled()).toBe(true);
  });

  test("accepts a reply of exactly the cap", async () => {
    const payload = paddedCountPayload(1234, CAP_BYTES);
    expect(new TextEncoder().encode(payload).byteLength).toBe(CAP_BYTES);
    const reply = countReply(payload, { chunkBytes: 1000 });
    const outcome = await readOutcome(reply.response);
    expect(outcome.message).toBeUndefined();
    expect(outcome.tokens).toBe(1234);
    expect(reply.cancelled()).toBe(false);
    expect(reply.drained()).toBe(true);
  });

  test("rejects a single chunk one byte over the cap", async () => {
    const payload = paddedCountPayload(1234, CAP_BYTES + 1);
    expect(new TextEncoder().encode(payload).byteLength).toBe(CAP_BYTES + 1);
    const outcome = await readOutcome(countReply(payload).response);
    expect(outcome.message).toBe("CountResponseTooLarge");
  });
});

describe("readChatInputTokens status rules", () => {
  test("counts a status 200 reply", async () => {
    const reply = countReply('{"input_tokens":12}', { status: 200 });
    expect(await readChatInputTokens(reply.response)).toBe(12);
  });

  test("ignores a 201 reply even though it is ok", async () => {
    const reply = countReply('{"input_tokens":12}', { status: 201 });
    expect(reply.response.ok).toBe(true);
    expect(await readChatInputTokens(reply.response)).toBeUndefined();
  });

  test("drains a non-2xx reply before deciding", async () => {
    const reply = countReply('{"input_tokens":12}', { status: 503 });
    expect(await readChatInputTokens(reply.response)).toBeUndefined();
    expect(reply.drained()).toBe(true);
  });

  test("returns undefined when the reply has no body", async () => {
    expect(await readChatInputTokens(new Response(null, { status: 200 }))).toBeUndefined();
  });
});

describe("readChatInputTokens token rules", () => {
  test("requires a positive input_tokens", async () => {
    expect(await tokensFor('{"input_tokens":0}')).toBeUndefined();
    expect(await tokensFor('{"input_tokens":-5}')).toBeUndefined();
    expect(await tokensFor('{"input_tokens":1}')).toBe(1);
  });

  test("requires a whole safe integer input_tokens", async () => {
    expect(await tokensFor('{"input_tokens":1.5}')).toBeUndefined();
    expect(await tokensFor('{"input_tokens":9007199254740992}')).toBeUndefined();
    expect(await tokensFor(`{"input_tokens":${String(Number.MAX_SAFE_INTEGER)}}`)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  test("requires a JSON object carrying a numeric input_tokens", async () => {
    expect(await tokensFor('{"input_tokens":"12"}')).toBeUndefined();
    expect(await tokensFor('{"output_tokens":12}')).toBeUndefined();
    expect(await tokensFor('[{"input_tokens":12}]')).toBeUndefined();
    expect(await tokensFor("null")).toBeUndefined();
    expect(await tokensFor('"12"')).toBeUndefined();
  });

  test("returns undefined for a malformed JSON body", async () => {
    expect(await tokensFor('{"input_tokens":')).toBeUndefined();
  });
});
