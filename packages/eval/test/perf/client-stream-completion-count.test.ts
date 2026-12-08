// Part of #521: stream completion-token counts must be whole

import { describe, expect, test } from "bun:test";

import type { PerfEngineClient } from "../../src/perf/client.js";

import { createHttpPerfEngineClient } from "../../src/perf/client.js";
import { createManualClock } from "./fake-engine.js";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const CHAT_DELTA_FRAME = 'data: {"choices":[{"delta":{"content":"x"}}]}\n\n';
const COMPLETION_TEXT_FRAME = 'data: {"choices":[{"text":"x"}]}\n\n';

function bodyWith(usageJson: string): string {
  return CHAT_DELTA_FRAME.repeat(3) + `data: {"usage":${usageJson}}\n\n` + "data: [DONE]\n\n";
}

function completionBodyWith(usageJson: string): string {
  return COMPLETION_TEXT_FRAME.repeat(3) + `data: {"usage":${usageJson}}\n\n` + "data: [DONE]\n\n";
}

function clientReturning(body: string): PerfEngineClient {
  const fetchImpl: FetchLike = async (): Promise<Response> => {
    await Promise.resolve();
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  return createHttpPerfEngineClient("http://127.0.0.1:9", {
    clock: createManualClock(0),
    fetchImpl: fetchImpl as typeof fetch,
  });
}

function streamChat(client: PerfEngineClient): ReturnType<PerfEngineClient["streamChat"]> {
  return client.streamChat({
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 8,
  });
}

function streamCompletion(
  client: PerfEngineClient,
): ReturnType<PerfEngineClient["streamCompletion"]> {
  return client.streamCompletion({ prompt: "hi", maxTokens: 8 });
}

describe("createHttpPerfEngineClient completion-token counts", () => {
  test("R1 a fractional chat usage count falls back to the content deltas", async () => {
    const result = await streamChat(clientReturning(bodyWith('{"completion_tokens":2.5}')));

    expect(result.completionTokens).toBe(3);
  });

  test("R2 a negative chat usage count falls back to the content deltas", async () => {
    const result = await streamChat(clientReturning(bodyWith('{"completion_tokens":-4}')));

    expect(result.completionTokens).toBe(3);
  });

  test("R3 an unsafe integer chat usage count falls back to the content deltas", async () => {
    const result = await streamChat(
      clientReturning(bodyWith('{"completion_tokens":9007199254740992}')),
    );

    expect(result.completionTokens).toBe(3);
  });

  test("R4 a fractional completion usage count falls back to the text deltas", async () => {
    const result = await streamCompletion(
      clientReturning(completionBodyWith('{"completion_tokens":2.5}')),
    );

    expect(result.completionTokens).toBe(3);
  });

  test("G1 a whole chat usage count wins over the content-delta count", async () => {
    const result = await streamChat(clientReturning(bodyWith('{"completion_tokens":7}')));

    expect(result.completionTokens).toBe(7);
  });

  test("G2 a whole zero chat usage count is kept", async () => {
    const result = await streamChat(clientReturning(bodyWith('{"completion_tokens":0}')));

    expect(result.completionTokens).toBe(0);
  });

  test("G3 a string chat usage count falls back to the content deltas", async () => {
    const result = await streamChat(clientReturning(bodyWith('{"completion_tokens":"5"}')));

    expect(result.completionTokens).toBe(3);
  });

  test("G4 a non-finite chat usage count falls back to the content deltas", async () => {
    const result = await streamChat(clientReturning(bodyWith('{"completion_tokens":1e999}')));

    expect(result.completionTokens).toBe(3);
  });

  test("G5 the raw fractional usage object still reaches the final payload", async () => {
    const result = await streamChat(clientReturning(bodyWith('{"completion_tokens":2.5}')));

    expect(result.final["usage"]).toEqual({ completion_tokens: 2.5 });
  });
});
