import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { join } from "node:path";

import type { ResolvedEnv } from "../src/types.js";

import { resolveEnv } from "../src/env.js";
import { probeHealthEndpoint } from "../src/probe.js";
import { mkdirSync, writeFileSync } from "../src/safe-fs.js";
import { serverStatus, startServer } from "../src/server.js";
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

interface HealthCall {
  url: string;
  status: number | null;
  cancelled: () => boolean;
}

/**
 * Answer every fetch from `statuses` in order (a null entry refuses the
 * connection; past the end, the last entry repeats), each with its own
 * tracked body, and record every answered call.
 */
function stubFetchSequence(statuses: (number | null)[]): {
  spy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  calls: HealthCall[];
} {
  const calls: HealthCall[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(((input: Request | URL | string) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const status = statuses[Math.min(calls.length, statuses.length - 1)] ?? null;
    if (status === null) {
      calls.push({ url, status, cancelled: () => false });
      return Promise.reject(new Error("connection refused"));
    }
    const tracked = trackedBody();
    calls.push({ url, status, cancelled: tracked.cancelled });
    return Promise.resolve(new Response(tracked.body, { status }));
  }) as unknown as typeof fetch);
  return { spy, calls };
}

describe("startServer /health response bodies", () => {
  const KEY = { name: "health-body-start" };
  let temp: ReturnType<typeof makeTempRuntime>;
  let originalEnv: NodeJS.ProcessEnv;
  const restores: (() => void)[] = [];

  beforeEach(() => {
    temp = makeTempRuntime();
    originalEnv = { ...process.env };
    for (const [k, v] of Object.entries(envForTemp(temp))) {
      if (v !== undefined) process.env[k] = v;
    }
    const modelDir = join(temp.modelsDir, "Demo");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "demo.gguf"), "");
    const binDir = join(temp.devStorage, "fake-bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "llama-server"), "#!/bin/sh\nexit 0\n");
    process.env["LLAMA_CPP_BIN"] = binDir;
    process.env["LLAMA_CPP_HOST"] = "127.0.0.1";
    process.env["LLAMA_CPP_PORT"] = "29367";
    mkdirSync(temp.runtimeDir, { recursive: true });
  });

  afterEach(() => {
    while (restores.length > 0) restores.pop()?.();
    process.env = originalEnv;
    temp.cleanup();
  });

  function stubSpawn(): ReturnType<typeof spyOn<typeof childProcess, "spawn">> {
    const spy = spyOn(childProcess, "spawn").mockImplementation((() => ({
      pid: process.pid,
      unref: (): undefined => undefined,
    })) as unknown as typeof childProcess.spawn);
    restores.push(() => {
      spy.mockRestore();
    });
    return spy;
  }

  function healthCalls(calls: HealthCall[]): HealthCall[] {
    return calls.filter((c) => c.url === "http://127.0.0.1:29367/health");
  }

  // Part of #367: detectPortConflict's pre-flight /health dial.
  test("cancels the port-conflict pre-flight /health body", async () => {
    const { spy, calls } = stubFetchSequence([401]);
    restores.push(() => {
      spy.mockRestore();
    });

    const result = await startServer({ key: KEY, target: "Demo/demo.gguf" });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/already bound/);
    const health = healthCalls(calls);
    expect(health.length).toBeGreaterThanOrEqual(1);
    expect(health[0]?.status).toBe(401);
    expect(health[0]?.cancelled()).toBe(true);
  });

  // Part of #367: probeHealthOnce in the start-readiness poll, per branch.
  for (const [label, sequence] of [
    ["200 (ready)", [null, 200]],
    ["503 (loading)", [null, 503, 200]],
    ["404 (foreign listener)", [null, 404, 200]],
  ] as const) {
    test(`cancels each readiness-poll /health body on a ${label} answer`, async () => {
      stubSpawn();
      const { spy, calls } = stubFetchSequence([...sequence]);
      restores.push(() => {
        spy.mockRestore();
      });

      const result = await startServer({ key: KEY, target: "Demo/demo.gguf" });

      expect(result.ok).toBe(true);
      const polls = healthCalls(calls).slice(1);
      expect(polls.map((c) => c.status)).toEqual(sequence.slice(1));
      for (const poll of polls) expect(poll.cancelled()).toBe(true);
    }, 15_000);
  }
});
