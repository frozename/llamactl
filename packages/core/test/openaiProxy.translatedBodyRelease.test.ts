import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedEnv } from "../src/types.js";

import { resolveEnv } from "../src/env.js";
import { openaiProxy } from "../src/index.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
});

function tempEnv(): { env: ResolvedEnv; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-openai-proxy-body-release-"));
  return {
    env: resolveEnv({
      DEV_STORAGE: dir,
      LOCAL_AI_RUNTIME_DIR: dir,
      LLAMA_CPP_MODELS: join(dir, "models"),
    }),
    dir,
    cleanup: (): void => {
      rmSync(dir, { recursive: true, force: true });
    },
  } satisfies { env: ResolvedEnv; dir: string; cleanup: () => void };
}

const completion = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "hi" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

function stubCompletionFetch(): void {
  globalThis.fetch = ((_input: Request | URL | string, _init?: RequestInit) =>
    Promise.resolve(Response.json(completion))) as typeof globalThis.fetch;
}

describe("openaiProxy translated body release", () => {
  test("Anthropic JSON translation reads the upstream once", async () => {
    const { env, cleanup } = tempEnv();
    const clone = spyOn(Response.prototype, "clone");
    try {
      stubCompletionFetch();
      const res = await openaiProxy.proxyOpenAI(
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-compatible-test",
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 16,
          }),
        }),
        env,
      );
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(JSON.parse(text)).toMatchObject({
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "hi" }],
      });
      expect(clone.mock.calls.length).toBe(0);
    } finally {
      clone.mockRestore();
      cleanup();
    }
  });

  test("Responses JSON translation reads the upstream once", async () => {
    const { env, cleanup } = tempEnv();
    const clone = spyOn(Response.prototype, "clone");
    try {
      stubCompletionFetch();
      const res = await openaiProxy.proxyOpenAI(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "m", input: "hi" }),
        }),
        env,
      );
      const body = (await res.json()) as { object?: string };
      expect(res.status).toBe(200);
      expect(body.object).toBe("response");
      expect(clone.mock.calls.length).toBe(0);
    } finally {
      clone.mockRestore();
      cleanup();
    }
  });

  test("synthesized oMLX SSE releases the original upstream body", async () => {
    const up = Response.json(completion);
    const out = await openaiProxy.__maybeSynthesizeOmlxSseResponseForTests(
      { clientRequestedStream: true },
      up,
    );
    expect(out).not.toBeNull();
    expect(out?.headers.get("content-type")).toContain("text/event-stream");
    expect(up.bodyUsed).toBe(true);
  });

  test("oMLX SSE synthesis leaves an error envelope passthrough-readable", async () => {
    const up = Response.json({ error: { message: "x" } });
    const out = await openaiProxy.__maybeSynthesizeOmlxSseResponseForTests(
      { clientRequestedStream: true },
      up,
    );
    expect(out).toBeNull();
    expect(up.bodyUsed).toBe(false);
  });
});
