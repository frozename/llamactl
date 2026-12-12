// Part of #367
import { afterEach, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedEnv } from "../../src/types.js";

import { resolveEnv } from "../../src/env.js";
import { openaiProxy } from "../../src/index.js";
import { readWorkloadEpoch } from "../../src/kvstore/index.js";
import {
  canonicalRequestSha,
  openResponseCacheStorage,
  ResponseCacheRegistry,
} from "../../src/responsecache/index.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

interface TempRuntime {
  root: string;
  env: ResolvedEnv;
  cleanup: () => void;
}

interface SpyCalls {
  mock: { calls: unknown[][] };
}

const MODEL = "Qwen3.6-35B-A3B-GGUF/Qwen3.6-35B-A3B-Q8_0.gguf";
const originalMaxEntry = process.env["LLAMACTL_RESPONSE_CACHE_MAX_ENTRY_MB"];
const originalFetch = globalThis.fetch;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function makeTempRuntime(): TempRuntime {
  const root = mkdtempSync(join(tmpdir(), "llamactl-responsecache-bounded-"));
  return {
    root,
    env: resolveEnv({
      ...process.env,
      DEV_STORAGE: root,
      LOCAL_AI_RUNTIME_DIR: root,
      LLAMA_CPP_MODELS: join(root, "models"),
    }),
    cleanup: (): void => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function writeModelRunWorkload(
  runtimeRoot: string,
  workload: string,
  port: number,
  rel = MODEL,
): void {
  const dir = join(runtimeRoot, "workloads", workload);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "llama-server.pid"), `${String(process.pid)}\n`);
  writeFileSync(
    join(dir, "llama-server.state"),
    JSON.stringify({
      rel,
      extraArgs: [],
      host: "127.0.0.1",
      port,
      binary: "/x/llama-server",
      pid: process.pid,
      startedAt: "2026-05-24T00:00:00.000Z",
      tunedProfile: null,
    }),
  );
}

function installChatUpstream(fixture: () => Response): { readonly calls: number } {
  let calls = 0;
  globalThis.fetch = ((input: Request | URL | string, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method =
      init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET");
    if (method === "POST" && new URL(url).pathname === "/v1/chat/completions") {
      calls += 1;
      return Promise.resolve(fixture());
    }
    return Promise.resolve(new Response("", { status: 404 }));
  }) as typeof fetch;
  return {
    get calls(): number {
      return calls;
    },
  };
}

function requestBody(content: string): string {
  return JSON.stringify({
    model: MODEL,
    messages: [{ role: "user", content }],
    temperature: 0,
    stream: true,
  });
}

function proxyChat(body: string, env: ResolvedEnv): Promise<Response> {
  return openaiProxy.proxyOpenAI(
    new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
    env,
  );
}

function cacheEntryFor(runtime: TempRuntime, body: string): unknown {
  const workloadEpoch = readWorkloadEpoch({ name: "wl-a" }, runtime.env);
  if (!workloadEpoch) throw new Error("missing workload epoch for wl-a");
  const storage = openResponseCacheStorage(runtime.root);
  try {
    const registry = new ResponseCacheRegistry(storage);
    return registry.findBySha({
      sha: canonicalRequestSha(body),
      model: MODEL,
      workload: "wl-a",
      workloadEpoch,
      protocolVariant: "openai",
    });
  } finally {
    storage.close();
  }
}

function sseEventBytes(totalBytes: number): Uint8Array {
  const prefix = 'data: {"choices":[{"delta":{"content":"';
  const suffix = '"}}]}\n\n';
  const paddingBytes = totalBytes - prefix.length - suffix.length;
  if (paddingBytes < 0) throw new Error("SSE event target is too small");
  return textEncoder.encode(`${prefix}${"x".repeat(paddingBytes)}${suffix}`);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function raceProxyResponse(resPromise: Promise<Response>): Promise<"responded" | "buffered"> {
  let respondTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      resPromise.then(() => "responded" as const),
      new Promise<"buffered">((resolve) => {
        respondTimer = setTimeout(() => {
          resolve("buffered");
        }, 1500);
      }),
    ]);
  } finally {
    if (respondTimer !== undefined) clearTimeout(respondTimer);
  }
}

function parsedConsoleWarnEvents(spy: SpyCalls): Record<string, unknown>[] {
  return spy.mock.calls
    .map((call: unknown[]) => {
      const [message] = call;
      if (typeof message !== "string") return null;
      try {
        return JSON.parse(message) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter(
      (entry: Record<string, unknown> | null): entry is Record<string, unknown> => entry !== null,
    );
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalMaxEntry === undefined) delete process.env["LLAMACTL_RESPONSE_CACHE_MAX_ENTRY_MB"];
  else process.env["LLAMACTL_RESPONSE_CACHE_MAX_ENTRY_MB"] = originalMaxEntry;
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
});

test("an over-cap cacheable SSE miss reaches the client before the upstream ends and is not cached", async () => {
  process.env["LLAMACTL_RESPONSE_CACHE_MAX_ENTRY_MB"] = "1";
  const runtime = makeTempRuntime();
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const eventChunks = [
    sseEventBytes(512 * 1024),
    sseEventBytes(512 * 1024),
    sseEventBytes(512 * 1024),
  ];
  const doneChunk = textEncoder.encode("data: [DONE]\n\n");
  installChatUpstream(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller): Promise<void> {
            for (const chunk of eventChunks) {
              controller.enqueue(chunk);
              await yieldToEventLoop();
            }
            await gate;
            controller.enqueue(doneChunk);
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  );
  try {
    writeModelRunWorkload(runtime.root, "wl-a", 19501);
    const body = requestBody("over-cap gated stream");
    const resPromise = proxyChat(body, runtime.env);

    try {
      const outcome = await raceProxyResponse(resPromise);
      expect(outcome).toBe("responded");

      const res = await resPromise;
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const receivedChunks: Uint8Array[] = [];
      let receivedByteCount = 0;
      while (receivedByteCount <= 1024 * 1024) {
        const read = await reader.read();
        if (read.done) break;
        receivedChunks.push(read.value);
        receivedByteCount += read.value.byteLength;
      }
      expect(receivedByteCount).toBeGreaterThan(1024 * 1024);

      releaseGate();
      for (;;) {
        const read = await reader.read();
        if (read.done) break;
        receivedChunks.push(read.value);
      }
      expect(concatBytes(receivedChunks)).toEqual(concatBytes([...eventChunks, doneChunk]));
      expect(cacheEntryFor(runtime, body)).toBeNull();
      expect(parsedConsoleWarnEvents(warnSpy)).toEqual([
        {
          event: "response_cache_skip_oversized",
          sha: canonicalRequestSha(body),
          model: MODEL,
        },
      ]);
    } finally {
      releaseGate();
    }
  } finally {
    warnSpy.mockRestore();
    runtime.cleanup();
  }
});

test("an endless over-cap SSE miss stops pulling near the cap and cancels the upstream when the client cancels", async () => {
  process.env["LLAMACTL_RESPONSE_CACHE_MAX_ENTRY_MB"] = "1";
  const runtime = makeTempRuntime();
  let pulledBytes = 0;
  let stop = false;
  let cancelled = false;
  // Read through a call so the narrowed `false` does not survive the awaits below.
  const upstreamCancelled = (): boolean => cancelled;
  const HARD_CEILING = 96 * 1024 * 1024;
  const EVENT_64K = sseEventBytes(64 * 1024);
  installChatUpstream(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller): Promise<void> {
            await new Promise((resolve) => {
              setTimeout(resolve, 2);
            });
            if (stop || pulledBytes >= HARD_CEILING) {
              controller.close();
              return;
            }
            controller.enqueue(EVENT_64K);
            pulledBytes += EVENT_64K.byteLength;
          },
          cancel(): void {
            cancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  );
  try {
    writeModelRunWorkload(runtime.root, "wl-a", 19501);
    const body = requestBody("endless over-cap stream");
    const resPromise = proxyChat(body, runtime.env);

    try {
      const outcome = await raceProxyResponse(resPromise);
      expect(outcome).toBe("responded");
      expect(pulledBytes).toBeLessThanOrEqual(2 * 1024 * 1024);

      const res = await resPromise;
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      await reader.cancel();

      const deadline = Date.now() + 1500;
      while (!upstreamCancelled() && Date.now() < deadline) {
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
      }
      expect(upstreamCancelled()).toBe(true);
    } finally {
      stop = true;
    }
  } finally {
    runtime.cleanup();
  }
});

test("a non-cacheable text/plain response is handed through without buffering", async () => {
  process.env["LLAMACTL_RESPONSE_CACHE_MAX_ENTRY_MB"] = "1";
  const runtime = makeTempRuntime();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  installChatUpstream(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller): Promise<void> {
            controller.enqueue(textEncoder.encode("part-1"));
            await yieldToEventLoop();
            await gate;
            controller.enqueue(textEncoder.encode("part-2"));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
      ),
  );
  try {
    writeModelRunWorkload(runtime.root, "wl-a", 19501);
    const body = requestBody("plain passthrough");
    const resPromise = proxyChat(body, runtime.env);

    try {
      const outcome = await raceProxyResponse(resPromise);
      expect(outcome).toBe("responded");

      releaseGate();
      const res = await resPromise;
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("part-1part-2");
    } finally {
      releaseGate();
    }
  } finally {
    runtime.cleanup();
  }
});

test("an under-cap SSE miss is still cached and replayed", async () => {
  process.env["LLAMACTL_RESPONSE_CACHE_MAX_ENTRY_MB"] = "1";
  const runtime = makeTempRuntime();
  const eventChunk = sseEventBytes(256 * 1024);
  const doneChunk = textEncoder.encode("data: [DONE]\n\n");
  const upstream = installChatUpstream(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller): Promise<void> {
            controller.enqueue(eventChunk);
            await yieldToEventLoop();
            controller.enqueue(doneChunk);
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  );
  try {
    writeModelRunWorkload(runtime.root, "wl-a", 19501);
    const body = requestBody("under-cap cached stream");

    const first = await proxyChat(body, runtime.env);
    expect(first.status).toBe(200);
    const firstText = await first.text();

    const second = await proxyChat(body, runtime.env);
    expect(second.status).toBe(200);
    const secondText = await second.text();
    expect(secondText).toBe(firstText);
    expect(upstream.calls).toBe(1);
    expect(cacheEntryFor(runtime, body)).not.toBeNull();
    expect(firstText).toBe(textDecoder.decode(concatBytes([eventChunk, doneChunk])));
  } finally {
    runtime.cleanup();
  }
});

test("a body-stream error inside the cap still propagates and caches nothing", async () => {
  process.env["LLAMACTL_RESPONSE_CACHE_MAX_ENTRY_MB"] = "1";
  const runtime = makeTempRuntime();
  installChatUpstream(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller): Promise<void> {
            await yieldToEventLoop();
            controller.enqueue(
              textEncoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
            );
            await yieldToEventLoop();
            controller.error(new Error("simulated upstream body failure"));
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  );
  try {
    writeModelRunWorkload(runtime.root, "wl-a", 19501);
    const body = requestBody("inside-cap error stream");

    let thrown: unknown;
    try {
      await proxyChat(body, runtime.env);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("simulated upstream body failure");
    expect(cacheEntryFor(runtime, body)).toBeNull();
  } finally {
    runtime.cleanup();
  }
});
