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

const F = "engine reported an error without a message";
const chatFallback = `/v1/chat/completions stream error: ${F}`;
const completionFallback = `/v1/completions stream error: ${F}`;

async function expectStreamError(promise: Promise<unknown>, message: string): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe(message);
}

describe("createHttpPerfEngineClient blank stream errors", () => {
  test("R1 chat blank string error falls back to a fixed message", async () => {
    const promise = streamChat(clientReturning('data: {"error":""}\n\ndata: [DONE]\n\n'));

    await expectStreamError(promise, chatFallback);
  });

  test("R2 chat whitespace string error falls back to a fixed message", async () => {
    const promise = streamChat(clientReturning('data: {"error":"   "}\n\ndata: [DONE]\n\n'));

    await expectStreamError(promise, chatFallback);
  });

  test("R3 chat empty object error falls back to a fixed message", async () => {
    const promise = streamChat(clientReturning('data: {"error":{}}\n\ndata: [DONE]\n\n'));

    await expectStreamError(promise, chatFallback);
  });

  test("R4 chat whitespace nested message falls back to a fixed message", async () => {
    const promise = streamChat(
      clientReturning('data: {"error":{"message":"  "}}\n\ndata: [DONE]\n\n'),
    );

    await expectStreamError(promise, chatFallback);
  });

  test("R5 chat array error falls back to a fixed message", async () => {
    const promise = streamChat(clientReturning('data: {"error":[]}\n\ndata: [DONE]\n\n'));

    await expectStreamError(promise, chatFallback);
  });

  test("R6 completion bare error line falls back to a fixed message", async () => {
    const promise = streamCompletion(clientReturning("error:\n\n"));

    await expectStreamError(promise, completionFallback);
  });

  test("R7 completion empty object error falls back to a fixed message", async () => {
    const promise = streamCompletion(clientReturning("error: {}\n\n"));

    await expectStreamError(promise, completionFallback);
  });

  test("R8 completion blank wrapped message falls back to a fixed message", async () => {
    const promise = streamCompletion(clientReturning('error: {"error":{"message":""}}\n\n'));

    await expectStreamError(promise, completionFallback);
  });

  test("R9 completion null wrapped error falls back to a fixed message", async () => {
    const promise = streamCompletion(clientReturning('error: {"error":null}\n\n'));

    await expectStreamError(promise, completionFallback);
  });

  test("G1 chat object detail without a message keeps its JSON", async () => {
    const promise = streamChat(clientReturning('data: {"error":{"code":503}}\n\ndata: [DONE]\n\n'));

    await expectStreamError(promise, '/v1/chat/completions stream error: {"code":503}');
  });

  test("G2 chat blank message beside real detail keeps the JSON", async () => {
    const promise = streamChat(
      clientReturning('data: {"error":{"message":"","code":500}}\n\ndata: [DONE]\n\n'),
    );

    await expectStreamError(
      promise,
      '/v1/chat/completions stream error: {"message":"","code":500}',
    );
  });

  test("G3 chat meaningful string error is trimmed", async () => {
    const promise = streamChat(
      clientReturning('data: {"error":"  model unloaded  "}\n\ndata: [DONE]\n\n'),
    );

    await expectStreamError(promise, "/v1/chat/completions stream error: model unloaded");
  });

  test("G4 chat zero and false errors keep their scalar detail", async () => {
    for (const [serialized, expected] of [
      ["0", "0"],
      ["false", "false"],
    ] as const) {
      const promise = streamChat(
        clientReturning(`data: {"error":${serialized}}\n\ndata: [DONE]\n\n`),
      );

      await expectStreamError(promise, `/v1/chat/completions stream error: ${expected}`);
    }
  });

  test("G5 completion non-JSON error line keeps its raw detail", async () => {
    const promise = streamCompletion(clientReturning("error: not json at all\n\n"));

    await expectStreamError(promise, "/v1/completions stream error: not json at all");
  });

  test("G6 chat null error field beside a delta is not an error", async () => {
    const result = await streamChat(
      clientReturning(
        'data: {"error":null,"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n',
      ),
    );

    expect(result.completionTokens).toBe(1);
  });
});
