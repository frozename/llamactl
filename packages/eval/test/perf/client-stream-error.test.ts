/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects/resolves matchers are typed as void. */
import { describe, expect, test } from "bun:test";

import type { PerfEngineClient } from "../../src/perf/client.js";

import { createHttpPerfEngineClient } from "../../src/perf/client.js";
import { createManualClock } from "./fake-engine.js";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function sseResponse(body: string | ReadableStream<Uint8Array>): Response {
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function clientReturning(body: string | ReadableStream<Uint8Array>): PerfEngineClient {
  const fetchImpl: FetchLike = async (): Promise<Response> => {
    await Promise.resolve();
    return sseResponse(body);
  };
  return createHttpPerfEngineClient("http://127.0.0.1:9", {
    clock: createManualClock(0),
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
}

function streamChat(client: PerfEngineClient): ReturnType<PerfEngineClient["streamChat"]> {
  return client.streamChat({
    messages: [{ role: "user", content: "hello" }],
    maxTokens: 8,
  });
}

function streamCompletion(
  client: PerfEngineClient,
): ReturnType<PerfEngineClient["streamCompletion"]> {
  return client.streamCompletion({ prompt: "hello", maxTokens: 8 });
}

describe("createHttpPerfEngineClient stream errors", () => {
  test("C1 a chat error object rejects with the path and message", async () => {
    const promise = streamChat(
      clientReturning(
        'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
          'data: {"error":{"code":400,"message":"context exceeded","type":"exceed_context_size_error"}}\n\n' +
          "data: [DONE]\n\n",
      ),
    );

    await expect(promise).rejects.toThrow("/v1/chat/completions stream error: context exceeded");
  });

  test("C2 a llama.cpp error line rejects a completion stream", async () => {
    const promise = streamCompletion(
      clientReturning('error: {"code":500,"message":"boom","type":"server_error"}\n\n'),
    );

    await expect(promise).rejects.toThrow("/v1/completions stream error: boom");
  });

  test("C3 a wrapped error line uses the nested message", async () => {
    const promise = streamCompletion(
      clientReturning('error: {"error":{"message":"wrapped boom"}}\n\n'),
    );

    await expect(promise).rejects.toThrow("/v1/completions stream error: wrapped boom");
  });

  test("C4 a string error payload rejects a chat stream", async () => {
    const promise = streamChat(
      clientReturning('data: {"error":"model unloaded"}\n\ndata: [DONE]\n\n'),
    );

    await expect(promise).rejects.toThrow("/v1/chat/completions stream error: model unloaded");
  });

  test("C5 an error object without a message rejects with its JSON", async () => {
    const promise = streamChat(clientReturning('data: {"error":{"code":503}}\n\ndata: [DONE]\n\n'));

    await expect(promise).rejects.toThrow('/v1/chat/completions stream error: {"code":503}');
  });

  test("C6 an error stops the read and cancels the body", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      'data: {"error":{"message":"stop"}}\n\n',
      'data: {"choices":[{"delta":{"content":"x"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"x"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"x"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"x"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"x"}}]}\n\n',
      "data: [DONE]\n\n",
    ].map((chunk) => encoder.encode(chunk));
    let cancelled = false;
    let pullCount = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller): void {
          const chunk = chunks[pullCount];
          if (chunk === undefined) return;
          controller.enqueue(chunk);
          pullCount += 1;
          if (pullCount === chunks.length) controller.close();
        },
        cancel(): void {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );

    const promise = streamChat(clientReturning(body));

    await expect(promise).rejects.toThrow("/v1/chat/completions stream error: stop");
    expect(cancelled).toBe(true);
    expect(pullCount).toBeLessThan(chunks.length);
  });

  test("L1 a last data event without a trailing newline or [DONE] is kept", async () => {
    const result = await streamChat(
      clientReturning(
        'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"y"}}],"usage":{"prompt_tokens":5,"completion_tokens":9}}',
      ),
    );

    expect(result.completionTokens).toBe(9);
    expect(result.promptTokens).toBe(5);
    expect(result.final["usage"]).toEqual({ prompt_tokens: 5, completion_tokens: 9 });
  });

  test("L2 a last delta without a trailing newline still counts", async () => {
    const result = await streamCompletion(
      clientReturning('data: {"choices":[{"text":"x"}]}\n\ndata: {"choices":[{"text":"y"}]}'),
    );

    expect(result.completionTokens).toBe(2);
  });

  test("L3 a trailing error line without a newline rejects", async () => {
    const promise = streamCompletion(
      clientReturning(
        'data: {"choices":[{"text":"x"}]}\n\nerror: {"code":500,"message":"tail boom"}',
      ),
    );

    await expect(promise).rejects.toThrow("/v1/completions stream error: tail boom");
  });

  test("L4 a trailing data error without a newline rejects", async () => {
    const promise = streamChat(
      clientReturning(
        'data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: {"error":{"message":"late boom"}}',
      ),
    );

    await expect(promise).rejects.toThrow("/v1/chat/completions stream error: late boom");
  });

  test("L5 a normal stream ending in [DONE] resolves", async () => {
    const result = await streamCompletion(
      clientReturning(
        'data: {"choices":[{"text":"x"}]}\n\n' +
          'data: {"choices":[{"text":"y"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n' +
          "data: [DONE]\n\n",
      ),
    );

    expect(result.completionTokens).toBe(2);
    expect(result.promptTokens).toBe(4);
  });

  test("G1 guard: usage after deltas still resolves token counts", async () => {
    const result = await streamChat(
      clientReturning(
        'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' +
          'data: {"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\n' +
          "data: [DONE]\n\n",
      ),
    );

    expect(result.completionTokens).toBe(3);
    expect(result.promptTokens).toBe(7);
  });

  test("G2 guard: a null error field beside a delta is not an error", async () => {
    const result = await streamChat(
      clientReturning(
        'data: {"error":null,"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n',
      ),
    );

    expect(result.completionTokens).toBe(1);
  });
});
