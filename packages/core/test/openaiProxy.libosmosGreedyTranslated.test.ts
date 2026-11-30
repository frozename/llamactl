// #557 S6: the libosmos greedy sanitiser runs on the translated body, so the
// /v1/messages and /v1/responses surfaces reach osmos-api in chat-completions
// shape (stop_sequences becomes stop) and /v1/completions reaches it as the
// legacy text body it already is. The rewrite therefore lands after request
// translation and before the upstream fetch on every arm: the log names the
// translated fields, the client still gets its native response shape back, and
// already-greedy translated bodies plus every other engine stay byte-identical.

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
  const dir = mkdtempSync(join(tmpdir(), "llamactl-openai-proxy-libosmos-translated-"));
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
const LIBOSMOS_PORT = 8285;
const GUFO_WORKLOAD = "gufo-host";
const GUFO_ALIAS = "gufo-ds41-flash";
const GUFO_PORT = 8291;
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

function sampled(value: unknown, greedy: number): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "number") return value !== greedy;
  return true;
}

// Fake upstream mirroring osmos-api's greedy-only acceptance on the libosmos
// port (absent/null sampling fields are greedy, non-numbers and non-greedy
// numbers are refused, stop accepts absent/null/empty-list only) and a plain
// chat-completion answer on every other port, so the Anthropic and Responses
// response translators have something valid to translate.
function installUpstreamStub(calls: ForwardedCall[]): void {
  globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, body });
    if (new URL(url).port !== String(LIBOSMOS_PORT)) {
      return Response.json(chatCompletionBody(body));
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
    return Response.json(chatCompletionBody(body));
  }) as unknown as typeof fetch;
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

function requestFor(pathname: string, bodyText: string): Request {
  return new Request(`http://localhost${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: bodyText,
  });
}

// Compact JSON.stringify output only: both stripVendorFieldsFromBody and the
// greedy rewrite re-serialise, so a non-compact request would fail the
// byte-identical pins for reasons unrelated to the sanitiser.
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

function completionsBody(model: string, sampling: Record<string, unknown>): string {
  return JSON.stringify({
    model,
    prompt: MODEL_TEXT,
    ...sampling,
  });
}

const NON_GREEDY_SAMPLING = {
  temperature: 0.7,
  top_p: 0.9,
  n: 2,
};

const GREEDY_SAMPLING = {
  temperature: 0,
  top_p: 1,
  n: 1,
};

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

async function responseRecord(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

test("T1: a /v1/messages request on a libosmos route forwards the translated body with stop_sequences rewritten away", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/messages",
        anthropicMessagesBody(LIBOSMOS_ALIAS, {
          temperature: 0.7,
          top_p: 0.9,
          top_k: 40,
          stop_sequences: ["\n"],
        }),
      ),
      t.env,
    );

    expect(res.status).toBe(200);
    expect(forwardedPathname(calls, LIBOSMOS_PORT)).toBe("/v1/chat/completions");
    const parsed = forwardedRecord(calls, LIBOSMOS_PORT);
    expect(parsed["model"]).toBe(LIBOSMOS_ALIAS);
    expect(parsed["messages"]).toEqual([{ role: "user", content: MODEL_TEXT }]);
    expect(parsed["max_tokens"]).toBe(16);
    expect(parsed["temperature"]).toBe(0);
    expect(parsed["top_p"]).toBe(1);
    // Only the four greedy fields are touched: top_k has no greedy form in
    // request.c, so the sanitiser leaves the translated value alone.
    expect(parsed["top_k"]).toBe(40);
    expect(hasKey(parsed, "stop")).toBe(false);
    expect(hasKey(parsed, "stop_sequences")).toBe(false);
    const events = greedyRewriteEvents(warnSpy.mock.calls);
    expect(events).toHaveLength(1);
    expect(events[0]?.["workload"]).toBe(LIBOSMOS_WORKLOAD);
    expect(events[0]?.["fields"]).toEqual(["temperature", "top_p", "stop"]);
    // The rewritten request never leaks into the answer: the client still gets
    // an Anthropic message back.
    const out = await responseRecord(res);
    expect(out["type"]).toBe("message");
    expect(out["stop_reason"]).toBe("end_turn");
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("T2: a /v1/responses request on a libosmos route forwards the translated body with translated field names", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/responses",
        responsesBody(LIBOSMOS_ALIAS, {
          max_output_tokens: 16,
          temperature: 0.7,
          top_p: 0.9,
          stop: ["\n"],
          seed: 7,
        }),
      ),
      t.env,
    );

    expect(res.status).toBe(200);
    expect(forwardedPathname(calls, LIBOSMOS_PORT)).toBe("/v1/chat/completions");
    const parsed = forwardedRecord(calls, LIBOSMOS_PORT);
    expect(parsed["model"]).toBe(LIBOSMOS_ALIAS);
    expect(parsed["messages"]).toEqual([{ role: "user", content: MODEL_TEXT }]);
    expect(parsed["max_tokens"]).toBe(16);
    expect(parsed["temperature"]).toBe(0);
    expect(parsed["top_p"]).toBe(1);
    expect(parsed["seed"]).toBe(7);
    expect(hasKey(parsed, "stop")).toBe(false);
    const events = greedyRewriteEvents(warnSpy.mock.calls);
    expect(events).toHaveLength(1);
    expect(events[0]?.["fields"]).toEqual(["temperature", "top_p", "stop"]);
    const out = await responseRecord(res);
    expect(out["object"]).toBe("response");
    expect(out["status"]).toBe("completed");
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("T3: a /v1/completions request on a libosmos route rewrites all four greedy fields including n", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = completionsBody(LIBOSMOS_ALIAS, {
      ...NON_GREEDY_SAMPLING,
      stop: "\n",
    });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/completions", bodyText), t.env);

    expect(res.status).toBe(200);
    expect(forwardedPathname(calls, LIBOSMOS_PORT)).toBe("/v1/completions");
    // The legacy body is not translated, so `stop` is dropped as sent and the
    // untouched request bytes are replaced by the rewritten record.
    expect(forwardedBodyText(calls, LIBOSMOS_PORT)).not.toBe(bodyText);
    expect(forwardedRecord(calls, LIBOSMOS_PORT)).toEqual({
      model: LIBOSMOS_ALIAS,
      prompt: MODEL_TEXT,
      temperature: 0,
      top_p: 1,
      n: 1,
    });
    const events = greedyRewriteEvents(warnSpy.mock.calls);
    expect(events).toHaveLength(1);
    expect(events[0]?.["fields"]).toEqual(["temperature", "top_p", "stop", "n"]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("T4: greedy translated bodies and every other engine forward byte-identical with no rewrite log", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    seedGufoHost(t.dir);
    installUpstreamStub(calls);

    // Already-greedy client bodies: the request translation is all the
    // upstream sees, and the sanitiser does not re-serialise it.
    const libosmosMessages = anthropicMessagesBody(LIBOSMOS_ALIAS, {
      ...GREEDY_SAMPLING,
      stop_sequences: [],
    });
    const messagesRes = await openaiProxy.proxyOpenAI(
      requestFor("/v1/messages", libosmosMessages),
      t.env,
    );
    expect(messagesRes.status).toBe(200);
    expect(forwardedBodyText(calls, LIBOSMOS_PORT)).toBe(
      JSON.stringify({
        model: LIBOSMOS_ALIAS,
        messages: [{ role: "user", content: MODEL_TEXT }],
        max_tokens: 16,
        temperature: 0,
        top_p: 1,
        stop: [],
      }),
    );

    const libosmosResponses = responsesBody(LIBOSMOS_ALIAS, {
      ...GREEDY_SAMPLING,
      stop: [],
    });
    const responsesRes = await openaiProxy.proxyOpenAI(
      requestFor("/v1/responses", libosmosResponses),
      t.env,
    );
    expect(responsesRes.status).toBe(200);
    expect(forwardedBodyText(calls, LIBOSMOS_PORT)).toBe(
      JSON.stringify({
        model: LIBOSMOS_ALIAS,
        messages: [{ role: "user", content: MODEL_TEXT }],
        temperature: 0,
        top_p: 1,
        stop: [],
      }),
    );

    // /v1/completions has no translation step, so the greedy request bytes are
    // forwarded verbatim.
    const libosmosCompletions = completionsBody(LIBOSMOS_ALIAS, GREEDY_SAMPLING);
    const completionsRes = await openaiProxy.proxyOpenAI(
      requestFor("/v1/completions", libosmosCompletions),
      t.env,
    );
    expect(completionsRes.status).toBe(200);
    expect(forwardedBodyText(calls, LIBOSMOS_PORT)).toBe(libosmosCompletions);

    // Every other engine keeps the non-greedy sampling fields it was given:
    // the sanitiser is engine-gated, not route-gated.
    const gufoMessages = anthropicMessagesBody(GUFO_ALIAS, {
      temperature: 0.7,
      stop_sequences: ["\n"],
    });
    const gufoMessagesRes = await openaiProxy.proxyOpenAI(
      requestFor("/v1/messages", gufoMessages),
      t.env,
    );
    expect(gufoMessagesRes.status).toBe(200);
    expect(forwardedBodyText(calls, GUFO_PORT)).toBe(
      JSON.stringify({
        model: GUFO_ALIAS,
        messages: [{ role: "user", content: MODEL_TEXT }],
        max_tokens: 16,
        temperature: 0.7,
        stop: ["\n"],
      }),
    );

    const gufoResponses = responsesBody(GUFO_ALIAS, {
      temperature: 0.7,
      stop: ["\n"],
    });
    const gufoResponsesRes = await openaiProxy.proxyOpenAI(
      requestFor("/v1/responses", gufoResponses),
      t.env,
    );
    expect(gufoResponsesRes.status).toBe(200);
    expect(forwardedBodyText(calls, GUFO_PORT)).toBe(
      JSON.stringify({
        model: GUFO_ALIAS,
        messages: [{ role: "user", content: MODEL_TEXT }],
        temperature: 0.7,
        stop: ["\n"],
      }),
    );

    const gufoCompletions = completionsBody(GUFO_ALIAS, {
      ...NON_GREEDY_SAMPLING,
      stop: ["\n"],
    });
    const gufoCompletionsRes = await openaiProxy.proxyOpenAI(
      requestFor("/v1/completions", gufoCompletions),
      t.env,
    );
    expect(gufoCompletionsRes.status).toBe(200);
    expect(forwardedBodyText(calls, GUFO_PORT)).toBe(gufoCompletions);

    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});
