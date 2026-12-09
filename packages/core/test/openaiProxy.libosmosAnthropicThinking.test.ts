// Part of #557
// osmos-api 934b51b9 tools/api/request.c:79-84 runs plain (no reasoning) mode
// when a top-level `thinking.type` is "disabled". translateAnthropicRequest
// drops `thinking`, so an Anthropic /v1/messages request that disabled thinking
// reaches libosmos without the switch and the answer comes back with a thinking
// block. These RED cases pin carrying exactly `{type: "disabled"}` onto the
// translated chat body; the guards pin the shapes that must not be carried.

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
  const dir = mkdtempSync(join(tmpdir(), "llamactl-openai-proxy-libosmos-thinking-"));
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
const LIBOSMOS_PORT = 8301;
const GUFO_WORKLOAD = "gufo-host";
const GUFO_ALIAS = "gufo-ds41-flash";
const GUFO_PORT = 8302;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKey(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function sampled(value: unknown, greedy: number): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "number") return value !== greedy;
  return true;
}

// Fake upstream mirroring osmos-api's greedy-only acceptance on the libosmos
// port (absent/null sampling fields are greedy, non-numbers and non-greedy
// numbers are refused, stop accepts absent/null/empty-list only) and a plain
// chat-completion answer on every other port. On libosmos it also mirrors
// request.c's plain-mode switches so reasoning_content appears unless the
// forwarded body explicitly disables thinking.
function installUpstreamStub(calls: ForwardedCall[]): void {
  globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, body });
    if (new URL(url).port !== String(LIBOSMOS_PORT)) {
      return Response.json(chatCompletionBody(body, true));
    }
    const parsed = body === null ? {} : (JSON.parse(body) as Record<string, unknown>);
    const stop = parsed["stop"];
    const n = parsed["n"];
    const nonGreedy =
      sampled(parsed["temperature"], 0) ||
      sampled(parsed["top_p"], 1) ||
      (hasKey(parsed, "stop") && stop !== null && !(Array.isArray(stop) && stop.length === 0)) ||
      (typeof n === "number" && Number.isInteger(n) && n !== 1);
    if (nonGreedy) {
      return Response.json({ error: { message: "greedy only" } }, { status: 400 });
    }
    const thinking = parsed["thinking"];
    const templateKwargs = parsed["chat_template_kwargs"];
    const plain =
      (isRecord(thinking) && thinking["type"] === "disabled") ||
      (isRecord(templateKwargs) && templateKwargs["enable_thinking"] === false) ||
      parsed["reasoning_effort"] === "none";
    return Response.json(chatCompletionBody(body, plain));
  }) as unknown as typeof fetch;
}

function chatCompletionBody(requestBody: string | null, plain: boolean): Record<string, unknown> {
  let model = "";
  if (requestBody !== null) {
    const parsed = JSON.parse(requestBody) as Record<string, unknown>;
    if (typeof parsed["model"] === "string") model = parsed["model"];
  }
  const message: Record<string, unknown> = { role: "assistant", content: "ok" };
  if (!plain) message["reasoning_content"] = "thought";
  return {
    id: "chatcmpl-libosmos",
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function requestFor(pathname: string, bodyText: string): Request {
  return new Request(`http://localhost${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: bodyText,
  });
}

function messagesBody(model: string, extra: Record<string, unknown>): string {
  return JSON.stringify({
    model,
    max_tokens: 16,
    messages: [{ role: "user", content: MODEL_TEXT }],
    ...extra,
  });
}

function forwardedTo(calls: readonly ForwardedCall[], port: number): ForwardedCall | undefined {
  return calls.filter((call) => call.url.includes(`:${String(port)}/`)).at(-1);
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

async function responseRecord(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

test("R1: anthropic thinking disabled is carried onto the libosmos chat body", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/messages", messagesBody(LIBOSMOS_ALIAS, { thinking: { type: "disabled" } })),
      t.env,
    );

    expect(res.status).toBe(200);
    expect(forwardedRecord(calls, LIBOSMOS_PORT)["thinking"]).toEqual({ type: "disabled" });
    const out = await responseRecord(res);
    expect(out["content"]).toEqual([{ type: "text", text: "ok" }]);
    const events = greedyRewriteEvents(warnSpy.mock.calls);
    expect(events).toHaveLength(1);
    expect(events[0]?.["workload"]).toBe(LIBOSMOS_WORKLOAD);
    expect(events[0]?.["fields"]).toEqual(["thinking"]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("R2: thinking disabled is carried alongside the greedy sampling rewrite", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/messages",
        messagesBody(LIBOSMOS_ALIAS, {
          temperature: 0.7,
          top_p: 0.9,
          thinking: { type: "disabled" },
        }),
      ),
      t.env,
    );

    expect(res.status).toBe(200);
    const forwarded = forwardedRecord(calls, LIBOSMOS_PORT);
    expect(forwarded["temperature"]).toBe(0);
    expect(forwarded["top_p"]).toBe(1);
    expect(forwarded["thinking"]).toEqual({ type: "disabled" });
    const events = greedyRewriteEvents(warnSpy.mock.calls);
    expect(events).toHaveLength(1);
    expect(events[0]?.["workload"]).toBe(LIBOSMOS_WORKLOAD);
    expect(events[0]?.["fields"]).toEqual(["temperature", "top_p", "thinking"]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("R3: a thinking budget is not copied onto the libosmos chat body", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/messages",
        messagesBody(LIBOSMOS_ALIAS, {
          thinking: { type: "disabled", budget_tokens: 1024 },
        }),
      ),
      t.env,
    );

    expect(res.status).toBe(200);
    expect(forwardedRecord(calls, LIBOSMOS_PORT)["thinking"]).toEqual({ type: "disabled" });
    const events = greedyRewriteEvents(warnSpy.mock.calls);
    expect(events).toHaveLength(1);
    expect(events[0]?.["workload"]).toBe(LIBOSMOS_WORKLOAD);
    expect(events[0]?.["fields"]).toEqual(["thinking"]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("G1: enabled anthropic thinking is not carried onto the libosmos chat body", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/messages",
        messagesBody(LIBOSMOS_ALIAS, {
          thinking: { type: "enabled", budget_tokens: 1024 },
        }),
      ),
      t.env,
    );

    expect(res.status).toBe(200);
    expect(hasKey(forwardedRecord(calls, LIBOSMOS_PORT), "thinking")).toBe(false);
    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
    const out = await responseRecord(res);
    const content = out["content"] as Record<string, unknown>[] | undefined;
    expect(content?.[0]?.["type"]).toBe("thinking");
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("G2: a libosmos messages request without thinking stays without thinking", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/messages", messagesBody(LIBOSMOS_ALIAS, {})),
      t.env,
    );

    expect(res.status).toBe(200);
    expect(hasKey(forwardedRecord(calls, LIBOSMOS_PORT), "thinking")).toBe(false);
    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("G3: thinking disabled is not carried onto another engine", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedGufoHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/messages", messagesBody(GUFO_ALIAS, { thinking: { type: "disabled" } })),
      t.env,
    );

    expect(res.status).toBe(200);
    expect(hasKey(forwardedRecord(calls, GUFO_PORT), "thinking")).toBe(false);
    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("G4: a native chat body with thinking disabled forwards byte-identical", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = JSON.stringify({
      model: LIBOSMOS_ALIAS,
      messages: [{ role: "user", content: MODEL_TEXT }],
      thinking: { type: "disabled" },
    });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(forwardedTo(calls, LIBOSMOS_PORT)?.body).toBe(bodyText);
    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
    expect(res.status).toBe(200);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("G5: a string thinking value is not carried onto the libosmos chat body", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/messages", messagesBody(LIBOSMOS_ALIAS, { thinking: "disabled" })),
      t.env,
    );

    expect(res.status).toBe(200);
    expect(hasKey(forwardedRecord(calls, LIBOSMOS_PORT), "thinking")).toBe(false);
    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});
