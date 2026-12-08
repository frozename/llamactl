// Part of #557
import { afterEach, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedEnv } from "../src/types.js";

import { resolveEnv } from "../src/env.js";
import { openaiProxy } from "../src/index.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
});

function tempEnv(): { env: ResolvedEnv; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-openai-proxy-libosmos-tool-input-modality-"));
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
  };
}

const LIBOSMOS_WORKLOAD = "libosmos-ds41-tool-input";
const LIBOSMOS_ALIAS = "DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
const LIBOSMOS_PORT = 8187;

function writeModelHostRoute(dir: string, workload: string, state: Record<string, unknown>): void {
  const workloadDir = join(dir, "workloads", workload);
  mkdirSync(workloadDir, { recursive: true });
  writeFileSync(join(workloadDir, "modelhost.pid"), `${String(process.pid)}\n`);
  writeFileSync(join(workloadDir, "modelhost.state"), JSON.stringify(state));
}

function seedLibosmosHost(dir: string): void {
  writeModelHostRoute(dir, LIBOSMOS_WORKLOAD, {
    kind: "ModelHost",
    engine: "libosmos",
    pid: process.pid,
    host: "127.0.0.1",
    port: LIBOSMOS_PORT,
    modelAliases: [LIBOSMOS_ALIAS],
    startedAt: "2026-11-08T00:00:00.000Z",
  });
}

interface ForwardedCall {
  url: string;
  body: string | null;
}

function installUpstreamStub(calls: ForwardedCall[]): void {
  globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, body });
    let model = "";
    if (body !== null) {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (typeof parsed["model"] === "string") model = parsed["model"];
    }
    return Response.json({
      id: "chatcmpl-libosmos",
      object: "chat.completion",
      created: 0,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "ok" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as unknown as typeof fetch;
}

function requestFor(pathname: string, bodyText: string): Request {
  return new Request(`http://localhost${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: bodyText,
  });
}

function toolConversationMessages(): unknown[] {
  return [
    { role: "user", content: "read it" },
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "open",
          input: { type: "file", path: "src/a.ts" },
        },
      ],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
    },
  ];
}

function anthropicMessagesBody(messages: unknown): string {
  return JSON.stringify({
    model: LIBOSMOS_ALIAS,
    max_tokens: 16,
    messages,
    tools: [
      {
        name: "open",
        input_schema: {
          type: "object",
          properties: {
            type: { type: "string" },
            path: { type: "string" },
          },
        },
      },
    ],
  });
}

function libosmosCalls(calls: readonly ForwardedCall[]): ForwardedCall[] {
  return calls.filter((call) => call.url.includes(`:${String(LIBOSMOS_PORT)}/`));
}

test("E1: a modality-looking tool_use input forwards to libosmos as text-only tool use", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/messages", anthropicMessagesBody(toolConversationMessages())),
      t.env,
    );

    expect(res.status).toBe(200);
    const forwarded = libosmosCalls(calls);
    expect(forwarded).toHaveLength(1);
    expect(new URL(forwarded[0]!.url).pathname).toBe("/v1/chat/completions");
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("E2: a real user image block is refused as an unsupported libosmos modality", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/messages",
        anthropicMessagesBody([
          {
            role: "user",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "AAAA" },
              },
            ],
          },
        ]),
      ),
      t.env,
    );

    expect(res.status).toBe(400);
    const payload = (await res.json()) as {
      type?: unknown;
      error?: Record<string, unknown>;
    } | null;
    expect(payload?.type).toBe("error");
    expect(payload?.error?.["type"]).toBe("invalid_request_error");
    expect(String(payload?.error?.["message"])).toContain("unsupported-modality");
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});
