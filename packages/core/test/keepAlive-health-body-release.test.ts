// Part of #367
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { StartServerResult, StopServerResult } from "../src/server.js";
import type { WorkloadKey } from "../src/workloadRuntime.js";

import { resolveEnv } from "../src/env.js";
import { runKeepAliveWorker, sleepWithAbort } from "../src/keepAlive.js";
import { mkdirSync, writeFileSync } from "../src/safe-fs.js";
import { workloadRuntimeDir } from "../src/workloadRuntime.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

describe("runKeepAliveWorker health response body release", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    temp = makeTempRuntime();
    originalFetch = globalThis.fetch;
    mkdirSync(temp.runtimeDir, { recursive: true });
    const modelDir = join(temp.modelsDir, "Demo");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "demo.gguf"), "");
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    temp.cleanup();
  });

  async function runPollCase(status: number): Promise<{
    requestedUrls: string[];
    cancels: number;
  }> {
    const env = envForTemp(temp);
    const resolved = resolveEnv(env);
    const key: WorkloadKey = { name: "health-body-release" };
    const observed = { requestedUrls: [] as string[], cancels: 0 };
    globalThis.fetch = Object.assign(
      (input: Request | URL | string): Promise<Response> => {
        observed.requestedUrls.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              pull(c): void {
                c.enqueue(new TextEncoder().encode("x".repeat(1024)));
              },
              cancel(): void {
                observed.cancels += 1;
              },
            }),
            { status },
          ),
        );
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const serverRuntimeDir = workloadRuntimeDir(resolved, key);
    mkdirSync(serverRuntimeDir, { recursive: true });
    writeFileSync(join(serverRuntimeDir, "llama-server.pid"), `${String(process.pid)}\n`);

    const controller = new AbortController();
    const start = (): Promise<StartServerResult> =>
      Promise.resolve({
        ok: true,
        pid: process.pid,
        endpoint: "http://127.0.0.1:65534",
        advertisedEndpoint: "http://127.0.0.1:65534",
        tunedProfile: null,
        retried: false,
      });
    const stop = (): Promise<StopServerResult> =>
      Promise.resolve({ stopped: true, pid: null, killed: false });
    const worker = runKeepAliveWorker({
      key,
      target: "Demo/demo.gguf",
      resolved,
      env,
      intervalSeconds: 0.02,
      maxBackoff: 0.02,
      signal: controller.signal,
      start,
      stop,
    });

    const healthFetchCount = (): number =>
      observed.requestedUrls.filter((url) => url.endsWith("/health")).length;
    for (let i = 0; i < 300 && healthFetchCount() < 2; i += 1) {
      await sleepWithAbort(0.01);
    }
    controller.abort();
    await worker;
    await sleepWithAbort(0.02);
    return observed;
  }

  function expectBodiesReleased(observed: { requestedUrls: string[]; cancels: number }): void {
    const healthFetches = observed.requestedUrls.filter((url) => url.endsWith("/health")).length;
    expect(observed.requestedUrls.some((url) => url.endsWith("/health"))).toBe(true);
    expect(healthFetches).toBeGreaterThanOrEqual(2);
    expect(observed.cancels).toBeGreaterThanOrEqual(1);
    expect(observed.cancels).toBe(healthFetches);
  }

  test("C1: a healthy health poll cancels every response body", async () => {
    expectBodiesReleased(await runPollCase(200));
  }, 10_000);

  test("C2: an unhealthy health poll cancels every response body", async () => {
    expectBodiesReleased(await runPollCase(503));
  }, 10_000);
});
