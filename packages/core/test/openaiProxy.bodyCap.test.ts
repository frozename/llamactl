// Part of #367
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedEnv } from "../src/types.js";

import { resolveEnv } from "../src/env.js";
import { openaiProxy } from "../src/index.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const CAP = 10 * 1024 * 1024;
const CHUNK = 1024 * 1024;

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
});

function tempEnv(extra?: Record<string, string>): {
  env: ResolvedEnv;
  dir: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-openai-proxy-core-"));
  return {
    env: resolveEnv({
      DEV_STORAGE: dir,
      LOCAL_AI_RUNTIME_DIR: dir,
      LLAMA_CPP_MODELS: join(dir, "models"),
      ...extra,
    }),
    dir,
    cleanup: (): void => {
      rmSync(dir, { recursive: true, force: true });
    },
  } satisfies { env: ResolvedEnv; dir: string; cleanup: () => void };
}

interface BodySource {
  readonly stream: ReadableStream<Uint8Array>;
  readonly pulledBytes: number;
  readonly cancelled: boolean;
}

function makeBodySource(bytes: Uint8Array): BodySource {
  let offset = 0;
  let pulledBytes = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + CHUNK, bytes.byteLength);
        const chunk = bytes.subarray(offset, end);
        offset = end;
        pulledBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel(): void {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get pulledBytes(): number {
      return pulledBytes;
    },
    get cancelled(): boolean {
      return cancelled;
    },
  };
}

type UpstreamCall = { url: string; bodyBytes: Uint8Array };

function installUpstreamStub(): UpstreamCall[] {
  const calls: UpstreamCall[] = [];
  globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body;
    let bodyBytes: Uint8Array;
    if (typeof body === "string") {
      bodyBytes = new TextEncoder().encode(body);
    } else if (body === undefined || body === null) {
      bodyBytes = new Uint8Array();
    } else {
      bodyBytes = new Uint8Array(await new Response(body).arrayBuffer());
    }
    calls.push({ url, bodyBytes });
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  return calls;
}

function jsonStreamRequest(
  path: string,
  source: BodySource,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: source.stream,
    duplex: "half",
  } as RequestInit);
}

function asciiPromptBytes(totalBytes: number): Uint8Array {
  const prefix = '{"prompt":"';
  const suffix = '"}';
  const paddingBytes = totalBytes - prefix.length - suffix.length;
  return new TextEncoder().encode(`${prefix}${"x".repeat(paddingBytes)}${suffix}`);
}

function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function expectStreamPayloadTooLarge(
  res: Response,
  calls: UpstreamCall[],
  source: BodySource,
): Promise<void> {
  expect(res.status).toBe(413);
  expect(await res.text()).toContain("Payload Too Large");
  expect(calls).toHaveLength(0);
  expect(source.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
  expect(source.cancelled).toBe(true);
}

test("c1: streamed chat JSON over the cap without content-length is bounded and cancelled", async () => {
  const t = tempEnv();
  try {
    const calls = installUpstreamStub();
    const bytes = asciiPromptBytes(24 * 1024 * 1024);
    const source = makeBodySource(bytes);

    const res = await openaiProxy.proxyOpenAI(
      jsonStreamRequest("/v1/chat/completions", source),
      t.env,
    );

    await expectStreamPayloadTooLarge(res, calls, source);
  } finally {
    t.cleanup();
  }
});

test("c2: an understated content-length does not trust the header or drain the stream", async () => {
  const t = tempEnv();
  try {
    const calls = installUpstreamStub();
    const bytes = asciiPromptBytes(24 * 1024 * 1024);
    const source = makeBodySource(bytes);

    const res = await openaiProxy.proxyOpenAI(
      jsonStreamRequest("/v1/chat/completions", source, { "content-length": "100" }),
      t.env,
    );

    await expectStreamPayloadTooLarge(res, calls, source);
  } finally {
    t.cleanup();
  }
});

test("c3: streamed anthropic JSON over the cap without content-length is bounded", async () => {
  const t = tempEnv();
  try {
    const calls = installUpstreamStub();
    const bytes = utf8Bytes(
      JSON.stringify({
        model: "m",
        max_tokens: 1,
        messages: [{ role: "user", content: "x".repeat(12 * 1024 * 1024) }],
      }),
    );
    const source = makeBodySource(bytes);

    const res = await openaiProxy.proxyOpenAI(jsonStreamRequest("/v1/messages", source), t.env);

    await expectStreamPayloadTooLarge(res, calls, source);
  } finally {
    t.cleanup();
  }
});

test("c4: streamed responses JSON over the cap without content-length is bounded", async () => {
  const t = tempEnv();
  try {
    const calls = installUpstreamStub();
    const bytes = utf8Bytes(JSON.stringify({ model: "m", input: "x".repeat(12 * 1024 * 1024) }));
    const source = makeBodySource(bytes);

    const res = await openaiProxy.proxyOpenAI(jsonStreamRequest("/v1/responses", source), t.env);

    await expectStreamPayloadTooLarge(res, calls, source);
  } finally {
    t.cleanup();
  }
});

test("c5: the cap counts UTF-8 bytes rather than string code units", async () => {
  const t = tempEnv();
  try {
    const calls = installUpstreamStub();
    const body = JSON.stringify({ prompt: "é".repeat(6 * 1024 * 1024) });
    expect(utf8Bytes(body).byteLength).toBeGreaterThan(CAP);
    expect(body.length).toBeLessThanOrEqual(CAP);

    const res = await openaiProxy.proxyOpenAI(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
      t.env,
    );

    expect(res.status).toBe(413);
    expect(await res.text()).toContain("Payload Too Large");
    expect(calls).toHaveLength(0);
  } finally {
    t.cleanup();
  }
});

test("g1: a streamed JSON body exactly at the cap forwards byte-for-byte", async () => {
  const t = tempEnv();
  try {
    const calls = installUpstreamStub();
    const bytes = asciiPromptBytes(CAP);
    expect(bytes.byteLength).toBe(CAP);
    const source = makeBodySource(bytes);

    const res = await openaiProxy.proxyOpenAI(
      jsonStreamRequest("/v1/chat/completions", source),
      t.env,
    );

    expect(res.status).not.toBe(413);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.bodyBytes.byteLength).toBe(bytes.byteLength);
    expect(sha256(calls[0]!.bodyBytes)).toBe(sha256(bytes));
  } finally {
    t.cleanup();
  }
});

test("g2: a small anthropic request still forwards to chat completions upstream", async () => {
  const t = tempEnv();
  try {
    const calls = installUpstreamStub();

    const res = await openaiProxy.proxyOpenAI(
      new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-3-7-sonnet",
          messages: [{ role: "user", content: "hello" }],
          max_tokens: 64,
        }),
      }),
      t.env,
    );

    expect(res.status).not.toBe(413);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/v1/chat/completions");
  } finally {
    t.cleanup();
  }
});
