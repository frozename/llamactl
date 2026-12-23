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
  const dir = mkdtempSync(join(tmpdir(), "llamactl-openai-proxy-libosmos-token-cap-"));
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

const LIBOSMOS_WORKLOAD = "libosmos-ds41";
const LIBOSMOS_ALIAS = "DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
const LIBOSMOS_PORT = 8185;
const GUFO_WORKLOAD = "gufo-host";
const GUFO_ALIAS = "gufo-ds41-flash";
const GUFO_PORT = 8191;
const MODEL_TEXT = "hi";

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

function seedGufoHost(dir: string): void {
  writeModelHostRoute(dir, GUFO_WORKLOAD, {
    kind: "ModelHost",
    engine: "llamacpp",
    pid: process.pid,
    host: "127.0.0.1",
    port: GUFO_PORT,
    modelAliases: [GUFO_ALIAS],
    startedAt: "2026-11-08T00:00:00.000Z",
  });
}

interface ForwardedCall {
  url: string;
  body: string | null;
}

function hasKey(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function tokenCapFor(parsed: Record<string, unknown>): unknown {
  if (hasKey(parsed, "max_completion_tokens") && parsed["max_completion_tokens"] !== null) {
    return parsed["max_completion_tokens"];
  }
  return parsed["max_tokens"];
}

function validTokenCap(cap: unknown): boolean {
  return (
    typeof cap === "number" && Number.isInteger(cap) && cap >= 0 && JSON.stringify(cap).length <= 9
  );
}

function chatCompletionBody(requestBody: string | null): Record<string, unknown> {
  let model = "";
  if (requestBody !== null) {
    const parsed = JSON.parse(requestBody) as Record<string, unknown>;
    if (typeof parsed["model"] === "string") model = parsed["model"];
  }
  return {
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
  };
}

function installUpstreamStub(calls: ForwardedCall[]): void {
  globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, body });
    if (new URL(url).port !== String(LIBOSMOS_PORT)) {
      return Response.json({ ok: true });
    }
    const parsed = body === null ? {} : (JSON.parse(body) as Record<string, unknown>);
    const cap = tokenCapFor(parsed);
    if (cap !== undefined && cap !== null && !validTokenCap(cap)) {
      return Response.json(
        { error: { message: "max_tokens: a positive integer" } },
        { status: 400 },
      );
    }
    return Response.json(chatCompletionBody(body));
  }) as unknown as typeof fetch;
}

function requestFor(pathname: string, bodyText: string): Request {
  return new Request(`http://localhost${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: bodyText,
  });
}

function chatBody(model: string, fields: Record<string, unknown>): string {
  return JSON.stringify({
    model,
    messages: [{ role: "user", content: MODEL_TEXT }],
    ...fields,
  });
}

function anthropicMessagesBody(model: string, sampling: Record<string, unknown>): string {
  return JSON.stringify({
    model,
    max_tokens: 16,
    messages: [{ role: "user", content: MODEL_TEXT }],
    ...sampling,
  });
}

function responsesBody(model: string, sampling: Record<string, unknown>): string {
  return JSON.stringify({
    model,
    input: MODEL_TEXT,
    ...sampling,
  });
}

function forwardedTo(calls: readonly ForwardedCall[], port: number): ForwardedCall | undefined {
  return calls.filter((call) => call.url.includes(`:${String(port)}/`)).at(-1);
}

function forwardedPathname(calls: readonly ForwardedCall[], port: number): string {
  const call = forwardedTo(calls, port);
  if (call === undefined) {
    throw new Error(`no forwarded call on port ${String(port)}`);
  }
  return new URL(call.url).pathname;
}

function forwardedBodyText(calls: readonly ForwardedCall[], port: number): string {
  const body = forwardedTo(calls, port)?.body;
  if (typeof body !== "string") {
    throw new Error(`no forwarded body on port ${String(port)}`);
  }
  return body;
}

function forwardedRecord(calls: readonly ForwardedCall[], port: number): Record<string, unknown> {
  return JSON.parse(forwardedBodyText(calls, port)) as Record<string, unknown>;
}

function greedyRewriteEvents(calls: readonly (readonly unknown[])[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const call of calls) {
    const arg: unknown = call[0];
    if (typeof arg !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(arg);
    } catch {
      continue;
    }
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (record["event"] === "libosmos_greedy_rewrite") out.push(record);
    }
  }
  return out;
}

test("K1: libosmos clamps max_tokens above the osmos-api integer cap", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/chat/completions", chatBody(LIBOSMOS_ALIAS, { max_tokens: 1_000_000_000 })),
      t.env,
    );

    expect(res.status).toBe(200);
    const parsed = forwardedRecord(calls, LIBOSMOS_PORT);
    expect(parsed["max_tokens"]).toBe(999_999_999);
    expect("max_completion_tokens" in parsed).toBe(false);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("K2: libosmos clamps max_completion_tokens without adding max_tokens", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/chat/completions",
        chatBody(LIBOSMOS_ALIAS, { max_completion_tokens: 4_294_967_295 }),
      ),
      t.env,
    );

    expect(res.status).toBe(200);
    const parsed = forwardedRecord(calls, LIBOSMOS_PORT);
    expect(parsed["max_completion_tokens"]).toBe(999_999_999);
    expect("max_tokens" in parsed).toBe(false);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("K3: libosmos clamps both token-cap fields and logs them in one rewrite event", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/chat/completions",
        chatBody(LIBOSMOS_ALIAS, {
          max_completion_tokens: 2_000_000_000,
          max_tokens: 3_000_000_000,
        }),
      ),
      t.env,
    );

    expect(res.status).toBe(200);
    const parsed = forwardedRecord(calls, LIBOSMOS_PORT);
    expect(parsed["max_completion_tokens"]).toBe(999_999_999);
    expect(parsed["max_tokens"]).toBe(999_999_999);
    const events = greedyRewriteEvents(warnSpy.mock.calls);
    expect(events).toHaveLength(1);
    expect(events[0]?.["workload"]).toBe(LIBOSMOS_WORKLOAD);
    expect(events[0]?.["fields"]).toEqual(["max_completion_tokens", "max_tokens"]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("K4: libosmos clamps an exponent-spelled integer token cap", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = `{"model":${JSON.stringify(LIBOSMOS_ALIAS)},"messages":[{"role":"user","content":"hi"}],"max_tokens":1e21}`;
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(200);
    const parsed = forwardedRecord(calls, LIBOSMOS_PORT);
    expect(parsed["max_tokens"]).toBe(999_999_999);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("K5: token caps are logged after greedy fields in the same rewrite event", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/chat/completions",
        chatBody(LIBOSMOS_ALIAS, { temperature: 0.7, max_tokens: 1_000_000_000 }),
      ),
      t.env,
    );

    expect(res.status).toBe(200);
    const parsed = forwardedRecord(calls, LIBOSMOS_PORT);
    expect(parsed["temperature"]).toBe(0);
    expect(parsed["max_tokens"]).toBe(999_999_999);
    const events = greedyRewriteEvents(warnSpy.mock.calls);
    expect(events).toHaveLength(1);
    expect(events[0]?.["workload"]).toBe(LIBOSMOS_WORKLOAD);
    expect(events[0]?.["fields"]).toEqual(["temperature", "max_tokens"]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("K6: translated Messages and Responses bodies clamp max_tokens before forwarding", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const messagesRes = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/messages",
        anthropicMessagesBody(LIBOSMOS_ALIAS, { max_tokens: 2_000_000_000 }),
      ),
      t.env,
    );
    expect(messagesRes.status).toBe(200);
    expect(forwardedPathname(calls, LIBOSMOS_PORT)).toBe("/v1/chat/completions");
    expect(forwardedRecord(calls, LIBOSMOS_PORT)["max_tokens"]).toBe(999_999_999);

    const responsesRes = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/responses",
        responsesBody(LIBOSMOS_ALIAS, { max_output_tokens: 2_000_000_000 }),
      ),
      t.env,
    );
    expect(responsesRes.status).toBe(200);
    expect(forwardedPathname(calls, LIBOSMOS_PORT)).toBe("/v1/chat/completions");
    expect(forwardedRecord(calls, LIBOSMOS_PORT)["max_tokens"]).toBe(999_999_999);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("G1: accepted and upstream-refused non-integer token caps forward byte-identical", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodies = [
      chatBody(LIBOSMOS_ALIAS, { max_tokens: 999_999_999 }),
      chatBody(LIBOSMOS_ALIAS, { max_tokens: 4096 }),
      chatBody(LIBOSMOS_ALIAS, { max_tokens: 0 }),
      chatBody(LIBOSMOS_ALIAS, { max_tokens: null }),
      chatBody(LIBOSMOS_ALIAS, { max_tokens: -1 }),
      chatBody(LIBOSMOS_ALIAS, { max_tokens: 4096.5 }),
      chatBody(LIBOSMOS_ALIAS, { max_tokens: 1_000_000_000.5 }),
      chatBody(LIBOSMOS_ALIAS, { max_completion_tokens: 1_000_000_000.5 }),
      chatBody(LIBOSMOS_ALIAS, { max_tokens: "2000000000" }),
      chatBody(LIBOSMOS_ALIAS, {}),
    ];
    for (const bodyText of bodies) {
      await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);
      expect(forwardedTo(calls, LIBOSMOS_PORT)?.body).toBe(bodyText);
    }
    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("G2: an over-cap max_tokens to a non-libosmos route forwards byte-identical", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedGufoHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(GUFO_ALIAS, { max_tokens: 2_000_000_000 });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(200);
    expect(forwardedTo(calls, GUFO_PORT)?.body).toBe(bodyText);
    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});
