/* eslint-disable @typescript-eslint/require-await -- Test fetch stubs implement the async fetch contract without artificial scheduling. */
import { describe, expect, it } from "bun:test";

import type { CompletionProbeConfig } from "../src/completion-probe.js";

import { probeCompletion } from "../src/completion-probe.js";

const CONFIG: CompletionProbeConfig = {
  path: "/v1/chat/completions",
  prompt: "ping",
  maxTokens: 1,
  timeoutMs: 500,
  everyNTicks: 4,
};

const ENDPOINT = "http://127.0.0.1:8086";

interface StreamStats {
  pulled: number;
  cancelled: boolean;
}

function responseWithUnconsumedBody(
  status: number,
  opts: { throwOnCancel?: boolean } = {},
): { response: Response; stats: StreamStats } {
  const stats: StreamStats = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller): void {
      stats.pulled++;
      controller.enqueue(new TextEncoder().encode("x".repeat(1024)));
    },
    cancel(): void {
      stats.cancelled = true;
      if (opts.throwOnCancel === true) throw new Error("cancel failed");
    },
  });
  return { response: new Response(stream, { status }), stats };
}

function fetchReturning(response: Response): typeof fetch {
  const stub = async (): Promise<Response> => response;
  return stub as unknown as typeof fetch;
}

describe("probeCompletion response body release (#367)", () => {
  it("cancels the unread body after a 200 classifies ok and resets failures", async () => {
    const { response, stats } = responseWithUnconsumedBody(200);

    const result = await probeCompletion(ENDPOINT, {
      config: CONFIG,
      fetch: fetchReturning(response),
      priorConsecutiveFailures: 1,
    });

    expect(result.ok).toBe(true);
    expect(result.classification).toBe("ok");
    expect(result.status).toBe(200);
    expect(result.consecutiveFailures).toBe(0);
    expect(stats.cancelled).toBe(true);
  });

  it("cancels the unread body after a 404 classifies misconfigured without changing failures", async () => {
    const { response, stats } = responseWithUnconsumedBody(404);

    const result = await probeCompletion(ENDPOINT, {
      config: CONFIG,
      fetch: fetchReturning(response),
      priorConsecutiveFailures: 1,
    });

    expect(result.ok).toBe(false);
    expect(result.classification).toBe("misconfigured");
    expect(result.status).toBe(404);
    expect(result.consecutiveFailures).toBe(1);
    expect(stats.cancelled).toBe(true);
  });

  it("cancels the unread body after a 503 classifies wedge and increments failures", async () => {
    const { response, stats } = responseWithUnconsumedBody(503);

    const result = await probeCompletion(ENDPOINT, {
      config: CONFIG,
      fetch: fetchReturning(response),
      priorConsecutiveFailures: 1,
    });

    expect(result.ok).toBe(false);
    expect(result.classification).toBe("wedge");
    expect(result.status).toBe(503);
    expect(result.consecutiveFailures).toBe(2);
    expect(stats.cancelled).toBe(true);
  });

  it("keeps a 200 ok when releasing the body reports a cancel failure", async () => {
    const { response, stats } = responseWithUnconsumedBody(200, { throwOnCancel: true });

    const result = await probeCompletion(ENDPOINT, {
      config: CONFIG,
      fetch: fetchReturning(response),
      priorConsecutiveFailures: 1,
    });

    expect(result.ok).toBe(true);
    expect(result.classification).toBe("ok");
    expect(result.status).toBe(200);
    expect(stats.cancelled).toBe(true);
  });

  it("classifies a null-body 204 as ok without throwing", async () => {
    const stub = async (): Promise<Response> => new Response(null, { status: 204 });

    const result = await probeCompletion(ENDPOINT, {
      config: CONFIG,
      fetch: stub as unknown as typeof fetch,
      priorConsecutiveFailures: 1,
    });

    expect(result.ok).toBe(true);
    expect(result.classification).toBe("ok");
    expect(result.status).toBe(204);
    expect(result.consecutiveFailures).toBe(0);
  });
});
