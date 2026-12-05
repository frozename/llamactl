import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { ResolvedEnv } from "../src/types.js";

import { resolveEnv } from "../src/env.js";
import { probeHealthEndpoint } from "../src/probe.js";
import { serverStatus } from "../src/server.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

function trackedBody(): {
  body: ReadableStream<Uint8Array>;
  cancelled: () => boolean;
} {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c): void {
      c.enqueue(new TextEncoder().encode("ok"));
    },
    cancel(): void {
      cancelled = true;
    },
  });
  return {
    body,
    cancelled: () => cancelled,
  };
}

function fetchReturning(response: Response): typeof globalThis.fetch {
  return (() => Promise.resolve(response)) as unknown as typeof globalThis.fetch;
}

describe("probeHealthEndpoint response bodies", () => {
  // Part of #367
  test("cancels an unread reachable response body before returning", async () => {
    const tracked = trackedBody();
    const fetch = fetchReturning(new Response(tracked.body, { status: 200 }));

    const probe = await probeHealthEndpoint("127.0.0.1", 8080, { fetch });

    expect(probe.reachable).toBe(true);
    expect(tracked.cancelled()).toBe(true);
  });

  // Part of #367
  test("cancels an unread unreachable response body before returning", async () => {
    const tracked = trackedBody();
    const fetch = fetchReturning(new Response(tracked.body, { status: 503 }));

    const probe = await probeHealthEndpoint("127.0.0.1", 8080, { fetch });

    expect(probe.reachable).toBe(false);
    expect(tracked.cancelled()).toBe(true);
  });
});

describe("serverStatus response bodies", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let resolved: ResolvedEnv;
  let originalEnv: NodeJS.ProcessEnv;
  let originalFetch: typeof globalThis.fetch;
  let tracked: ReturnType<typeof trackedBody>;

  beforeEach(() => {
    temp = makeTempRuntime();
    originalEnv = { ...process.env };
    for (const [k, v] of Object.entries(envForTemp(temp))) {
      if (v !== undefined) process.env[k] = v;
    }
    process.env["LLAMA_CPP_HOST"] = "127.0.0.1";
    process.env["LLAMA_CPP_PORT"] = "1";
    originalFetch = globalThis.fetch;
    tracked = trackedBody();
    globalThis.fetch = fetchReturning(new Response(tracked.body, { status: 503 }));
    resolved = resolveEnv();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
    temp.cleanup();
  });

  // Part of #367
  test("cancels the health response body before returning", async () => {
    const status = await serverStatus({ name: "health-body-release" }, resolved);

    expect(status.health.httpCode).toBe(503);
    expect(status.state).toBe("down");
    expect(tracked.cancelled()).toBe(true);
  });
});
