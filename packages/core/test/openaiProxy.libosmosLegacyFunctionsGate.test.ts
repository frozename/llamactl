// Part of #557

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
  const dir = mkdtempSync(join(tmpdir(), "llamactl-openai-proxy-libosmos-functions-"));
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
const LIBOSMOS_PORT = 8387;
const MODELRUN_MODEL = "models/ds41-run.gguf";
const MODELRUN_PORT = 8394;

const LEGACY_FUNCTION = {
  name: "lookup",
  description: "Look up a value",
  parameters: { type: "object", properties: {} },
} as const;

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

function expectFunctionsError(payload: unknown): void {
  const error = (payload as { error?: Record<string, unknown> } | null | undefined)?.error;
  expect(error?.["type"]).toBe("invalid_request_error");
  expect(error?.["code"]).toBe("unsupported-functions");
  expect(String(error?.["message"])).toContain("functions");
}

test("LF1: libosmos refuses legacy functions before forwarding", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(LIBOSMOS_ALIAS, { functions: [LEGACY_FUNCTION] });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(400);
    expectFunctionsError(await res.json());
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("LF2: libosmos refuses legacy functions with a forced function_call", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(LIBOSMOS_ALIAS, {
      functions: [LEGACY_FUNCTION],
      function_call: { name: "lookup" },
    });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(400);
    expectFunctionsError(await res.json());
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("LF3: libosmos refuses a forced function_call without functions", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(LIBOSMOS_ALIAS, { function_call: { name: "lookup" } });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(400);
    expectFunctionsError(await res.json());
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("LF4: libosmos refuses non-empty legacy functions even with function_call auto", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(LIBOSMOS_ALIAS, {
      functions: [LEGACY_FUNCTION],
      function_call: "auto",
    });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(400);
    expectFunctionsError(await res.json());
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("LF5: legacy functions refusal runs before the libosmos greedy rewrite", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(LIBOSMOS_ALIAS, {
      temperature: 0.7,
      functions: [LEGACY_FUNCTION],
    });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(400);
    expectFunctionsError(await res.json());
    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
    expect(libosmosCalls(calls)).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("LG1: empty or inert legacy function fields are forwarded byte-identical", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    for (const extra of [
      { functions: [] },
      { functions: null },
      { function_call: "auto" },
      { function_call: "none" },
      { function_call: null },
    ]) {
      calls.length = 0;
      const bodyText = chatBody(LIBOSMOS_ALIAS, extra);
      const res = await openaiProxy.proxyOpenAI(
        requestFor("/v1/chat/completions", bodyText),
        t.env,
      );

      expect(res.status).toBe(200);
      const forwarded = libosmosCalls(calls);
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0]?.body).toBe(bodyText);
    }
  } finally {
    t.cleanup();
  }
});

test("LG2: modern tools without legacy functions are forwarded byte-identical", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = chatBody(LIBOSMOS_ALIAS, {
      tools: [{ type: "function", function: LEGACY_FUNCTION }],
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

test("LG3: legacy functions to a llamacpp ModelRun are forwarded unchanged", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    writeLlamaServerWorkload(t.dir, "llamacpp-run", {
      rel: MODELRUN_MODEL,
      port: MODELRUN_PORT,
    });
    installUpstreamStub(calls);

    const bodyText = chatBody(MODELRUN_MODEL, {
      functions: [LEGACY_FUNCTION],
      function_call: { name: "lookup" },
    });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/chat/completions", bodyText), t.env);

    expect(res.status).toBe(200);
    const forwarded = forwardedTo(calls, MODELRUN_PORT);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.body).toBe(bodyText);
  } finally {
    t.cleanup();
  }
});
