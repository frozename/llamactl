// #557: legacy-path libosmos capability gate. osmos-api serves text-only chat
// generation and silently ignores constrained-decoding fields, so the proxy
// must refuse unsupported requests before translation-independent forwarding
// and before the greedy sanitiser can rewrite them.

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedEnv } from "../src/types.js";

import { resolveEnv } from "../src/env.js";
import { openaiProxy } from "../src/index.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const originalFetch = globalThis.fetch;
const originalUnifiedProxy = process.env["LLAMACTL_UNIFIED_PROXY"];

beforeEach(() => {
  delete process.env["LLAMACTL_UNIFIED_PROXY"];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
});

afterAll(() => {
  if (originalUnifiedProxy === undefined) delete process.env["LLAMACTL_UNIFIED_PROXY"];
  else process.env["LLAMACTL_UNIFIED_PROXY"] = originalUnifiedProxy;
});

function tempEnv(): { env: ResolvedEnv; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-openai-proxy-libosmos-gate-"));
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
const LIBOSMOS_PORT = 8385;
const MODELRUN_MODEL = "models/ds41-run.gguf";
const MODELRUN_PORT = 8392;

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

function writeLlamaServerWorkload(
  runtimeRoot: string,
  workload: string,
  state: { rel: string; port: number; extraArgs?: string[] },
): void {
  const dir = join(runtimeRoot, "workloads", workload);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "llama-server.pid"), `${String(process.pid)}\n`);
  writeFileSync(
    join(dir, "llama-server.state"),
    JSON.stringify({
      rel: state.rel,
      extraArgs: state.extraArgs ?? [],
      host: "127.0.0.1",
      port: state.port,
      binary: "/x/llama-server",
      pid: process.pid,
      startedAt: "2026-05-24T00:00:00.000Z",
      tunedProfile: null,
    }),
  );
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

function chatBody(model: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    model,
    messages: [{ role: "user", content: "hi" }],
    ...extra,
  });
}

function jsonSchemaChatBody(model: string): string {
  return chatBody(model, {
    response_format: {
      type: "json_schema",
      json_schema: { name: "x", schema: { type: "object" } },
    },
  });
}

function libosmosCalls(calls: readonly ForwardedCall[]): ForwardedCall[] {
  return calls.filter((call) => call.url.includes(`:${String(LIBOSMOS_PORT)}/`));
}

function forwardedTo(calls: readonly ForwardedCall[], port: number): ForwardedCall[] {
  return calls.filter((call) => call.url.includes(`:${String(port)}/`));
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

function expectOpenAICapabilityError(payload: unknown, code: string): void {
  const error = (payload as { error?: Record<string, unknown> } | null | undefined)?.error;
  expect(error?.["type"]).toBe("invalid_request_error");
  expect(error?.["code"]).toBe(code);
}

test("R1: libosmos refuses chat json_schema structured output before forwarding", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/chat/completions", jsonSchemaChatBody(LIBOSMOS_ALIAS)),
      t.env,
    );

    expect(res.status).toBe(400);
    expectOpenAICapabilityError(await res.json(), "unsupported-structured-output");
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("R2: libosmos refuses a top-level grammar before forwarding", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/chat/completions", chatBody(LIBOSMOS_ALIAS, { grammar: 'root ::= "a"' })),
      t.env,
    );

    expect(res.status).toBe(400);
    expectOpenAICapabilityError(await res.json(), "unsupported-structured-output");
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("R3: libosmos refuses embeddings as an unsupported operation", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/embeddings", JSON.stringify({ model: LIBOSMOS_ALIAS, input: "x" })),
      t.env,
    );

    expect(res.status).toBe(400);
    expectOpenAICapabilityError(await res.json(), "unsupported-operation");
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("R4: libosmos refuses an Anthropic image block as an unsupported modality", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/messages",
        JSON.stringify({
          model: LIBOSMOS_ALIAS,
          max_tokens: 16,
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: "AAAA" },
                },
              ],
            },
          ],
        }),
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
    t.cleanup();
  }
});

test("R5: libosmos refuses Responses json_schema structured output before forwarding", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/responses",
        JSON.stringify({
          model: LIBOSMOS_ALIAS,
          input: "hi",
          text: {
            format: { type: "json_schema", name: "x", schema: { type: "object" } },
          },
        }),
      ),
      t.env,
    );

    expect(res.status).toBe(400);
    expectOpenAICapabilityError(await res.json(), "unsupported-structured-output");
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("R6: capability refusal runs before the libosmos greedy rewrite", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(LIBOSMOS_ALIAS, {
      temperature: 0.7,
      response_format: {
        type: "json_schema",
        json_schema: { name: "x", schema: { type: "object" } },
      },
    });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
    expect(res.status).toBe(400);
    expectOpenAICapabilityError(await res.json(), "unsupported-structured-output");
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("R7: libosmos refuses Anthropic output_config.format structured output before forwarding", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/messages",
        JSON.stringify({
          model: LIBOSMOS_ALIAS,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
          output_config: {
            format: { type: "json_schema", schema: { type: "object" } },
          },
        }),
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
    expect(String(payload?.error?.["message"])).toContain("unsupported-structured-output");
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("G1: a plain greedy chat to the libosmos alias is forwarded once byte-identical", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(LIBOSMOS_ALIAS, { temperature: 0, top_p: 1, n: 1 });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(200);
    const forwarded = libosmosCalls(calls);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.body).toBe(bodyText);
  } finally {
    t.cleanup();
  }
});

test("G2: response_format type text on the libosmos alias is forwarded", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(LIBOSMOS_ALIAS, { response_format: { type: "text" } });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(200);
    const forwarded = libosmosCalls(calls);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.body).toBe(bodyText);
  } finally {
    t.cleanup();
  }
});

test("G3: tools with tool_choice auto on the libosmos alias are forwarded", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(LIBOSMOS_ALIAS, {
      tools: [
        {
          type: "function",
          function: {
            name: "lookup",
            description: "Look up a value",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
      tool_choice: "auto",
    });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(200);
    const forwarded = libosmosCalls(calls);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.body).toBe(bodyText);
  } finally {
    t.cleanup();
  }
});

test("G4: json_schema structured output to a llamacpp ModelRun is forwarded unchanged", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    writeLlamaServerWorkload(t.dir, "llamacpp-run", {
      rel: MODELRUN_MODEL,
      port: MODELRUN_PORT,
    });
    installUpstreamStub(calls);

    const bodyText = jsonSchemaChatBody(MODELRUN_MODEL);
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(200);
    const forwarded = forwardedTo(calls, MODELRUN_PORT);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.body).toBe(bodyText);
  } finally {
    t.cleanup();
  }
});
