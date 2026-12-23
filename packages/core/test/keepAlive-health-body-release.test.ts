// Part of #367
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { StartServerResult, StopServerResult } from "../src/server.js";
import type { WorkloadKey } from "../src/workloadRuntime.js";

import { resolveEnv } from "../src/env.js";
import { keepAliveLogFile, runKeepAliveWorker, sleepWithAbort } from "../src/keepAlive.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "../src/safe-fs.js";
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

  interface PollObservation {
    requestedUrls: string[];
    cancels: number;
    startCalls: number;
    log: string;
  }

  async function runPollCase(
    status: number,
    opts: { cancelRejects?: boolean } = {},
  ): Promise<PollObservation> {
    const env = envForTemp(temp);
    const resolved = resolveEnv(env);
    const key: WorkloadKey = { name: "health-body-release" };
    const observed: PollObservation = { requestedUrls: [], cancels: 0, startCalls: 0, log: "" };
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
              cancel(): Promise<void> {
                observed.cancels += 1;
                return opts.cancelRejects === true
                  ? Promise.reject(new Error("cancel rejected"))
                  : Promise.resolve();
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
    const start = (): Promise<StartServerResult> => {
      observed.startCalls += 1;
      return Promise.resolve({
        ok: true,
        pid: process.pid,
        endpoint: "http://127.0.0.1:65534",
        advertisedEndpoint: "http://127.0.0.1:65534",
        tunedProfile: null,
        retried: false,
      });
    };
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
    const logFile = keepAliveLogFile(resolved);
    observed.log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    return observed;
  }

  function expectBodiesReleased(observed: PollObservation): void {
    const healthFetches = observed.requestedUrls.filter((url) => url.endsWith("/health")).length;
    expect(observed.requestedUrls.some((url) => url.endsWith("/health"))).toBe(true);
    expect(healthFetches).toBeGreaterThanOrEqual(2);
    expect(observed.cancels).toBeGreaterThanOrEqual(1);
    expect(observed.cancels).toBe(healthFetches);
  }

  test("C1: a healthy health poll cancels every response body", async () => {
    const observed = await runPollCase(200);
    expectBodiesReleased(observed);
    // Healthy polls must never count as a drop: the server starts once, never restarts.
    expect(observed.startCalls).toBe(1);
    expect(observed.log).not.toContain("health lost");
  }, 10_000);

  test("C2: an unhealthy health poll cancels every response body", async () => {
    const observed = await runPollCase(503);
    expectBodiesReleased(observed);
    // Each 503 poll is a drop, so the worker restarts the server.
    expect(observed.startCalls).toBeGreaterThan(1);
    expect(observed.log).toContain("health lost");
  }, 10_000);

  test("C3: a rejected body cancel on a healthy poll does not trigger a restart", async () => {
    const observed = await runPollCase(200, { cancelRejects: true });
    expectBodiesReleased(observed);
    expect(observed.startCalls).toBe(1);
    expect(observed.log).not.toContain("health lost");
  }, 10_000);
});
