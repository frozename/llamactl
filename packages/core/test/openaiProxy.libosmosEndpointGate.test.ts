// Part of #557

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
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
  if (originalUnifiedProxy === undefined) delete process.env["LLAMACTL_UNIFIED_PROXY"];
  else process.env["LLAMACTL_UNIFIED_PROXY"] = originalUnifiedProxy;
  globalThis.fetch = originalFetch;
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
});

function tempEnv(): { env: ResolvedEnv; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-openai-proxy-libosmos-endpoint-gate-"));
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

const LIBOSMOS_WORKLOAD = "libosmos-endpoint-ds41";
const LIBOSMOS_ALIAS = "endpoint-deepseek-v41-flash-iq1m.gguf";
const LIBOSMOS_PORT = 8386;
const MODELRUN_WORKLOAD = "endpoint-llamacpp-run";
const MODELRUN_MODEL = "models/endpoint-gate-run.gguf";
const MODELRUN_PORT = 8393;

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

function expectOpenAICapabilityError(payload: unknown, code: string): void {
  const error = (payload as { error?: Record<string, unknown> } | null | undefined)?.error;
  expect(error?.["type"]).toBe("invalid_request_error");
  expect(error?.["code"]).toBe(code);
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

async function expectUnsupportedEndpoint(
  res: Response,
  workload: string,
  pathname: string,
): Promise<void> {
  expect(res.status).toBe(400);
  const payload = (await res.json()) as { error?: Record<string, unknown> };
  expectOpenAICapabilityError(payload, "unsupported-endpoint");
  expect(String(payload.error?.["message"])).toContain(workload);
  expect(String(payload.error?.["message"])).toContain(pathname);
}

test("E1: libosmos refuses /v1/completions before forwarding", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/completions", JSON.stringify({ model: LIBOSMOS_ALIAS, prompt: "hi" })),
      t.env,
    );

    await expectUnsupportedEndpoint(res, LIBOSMOS_WORKLOAD, "/v1/completions");
    expect(forwardedTo(calls, LIBOSMOS_PORT)).toEqual([]);
    expect(greedyRewriteEvents(warnSpy.mock.calls)).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    t.cleanup();
  }
});

test("E2: libosmos refuses /infill before forwarding", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/infill",
        JSON.stringify({ model: LIBOSMOS_ALIAS, input_prefix: "a", input_suffix: "b" }),
      ),
      t.env,
    );

    await expectUnsupportedEndpoint(res, LIBOSMOS_WORKLOAD, "/infill");
    expect(forwardedTo(calls, LIBOSMOS_PORT)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("E3: libosmos refuses /v1/messages/count_tokens before forwarding", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor(
        "/v1/messages/count_tokens",
        JSON.stringify({
          model: LIBOSMOS_ALIAS,
          messages: [{ role: "user", content: "hi" }],
        }),
      ),
      t.env,
    );

    await expectUnsupportedEndpoint(res, LIBOSMOS_WORKLOAD, "/v1/messages/count_tokens");
    expect(forwardedTo(calls, LIBOSMOS_PORT)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("G1: a greedy chat with a query string is forwarded byte-identical", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const bodyText = JSON.stringify({
      model: LIBOSMOS_ALIAS,
      messages: [{ role: "user", content: "hi" }],
      temperature: 0,
    });
    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/chat/completions?trace=1", bodyText),
      t.env,
    );

    expect(res.status).toBe(200);
    const forwarded = forwardedTo(calls, LIBOSMOS_PORT);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.body).toBe(bodyText);
    expect(new URL(forwarded[0]?.url ?? "").pathname).toBe("/v1/chat/completions");
  } finally {
    t.cleanup();
  }
});

test("G2: an Anthropic text message reaches libosmos as chat completions", async () => {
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
        }),
      ),
      t.env,
    );

    expect(res.status).toBe(200);
    const forwarded = forwardedTo(calls, LIBOSMOS_PORT);
    expect(forwarded).toHaveLength(1);
    expect(new URL(forwarded[0]?.url ?? "").pathname).toBe("/v1/chat/completions");
  } finally {
    t.cleanup();
  }
});

test("G3: a Responses request reaches libosmos as chat completions", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    seedLibosmosHost(t.dir);
    installUpstreamStub(calls);

    const res = await openaiProxy.proxyOpenAI(
      requestFor("/v1/responses", JSON.stringify({ model: LIBOSMOS_ALIAS, input: "hi" })),
      t.env,
    );

    expect(res.status).toBe(200);
    const forwarded = forwardedTo(calls, LIBOSMOS_PORT);
    expect(forwarded).toHaveLength(1);
    expect(new URL(forwarded[0]?.url ?? "").pathname).toBe("/v1/chat/completions");
  } finally {
    t.cleanup();
  }
});

test("G4: libosmos embeddings keep the unsupported-operation capability refusal", async () => {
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
    expect(forwardedTo(calls, LIBOSMOS_PORT)).toEqual([]);
  } finally {
    t.cleanup();
  }
});

test("G5: a llamacpp ModelRun still receives /v1/completions unchanged", async () => {
  const t = tempEnv();
  const calls: ForwardedCall[] = [];
  try {
    writeLlamaServerWorkload(t.dir, MODELRUN_WORKLOAD, {
      rel: MODELRUN_MODEL,
      port: MODELRUN_PORT,
    });
    installUpstreamStub(calls);

    const bodyText = JSON.stringify({ model: MODELRUN_MODEL, prompt: "hi" });
    const res = await openaiProxy.proxyOpenAI(requestFor("/v1/completions", bodyText), t.env);

    expect(res.status).toBe(200);
    const forwarded = forwardedTo(calls, MODELRUN_PORT);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.body).toBe(bodyText);
  } finally {
    t.cleanup();
  }
});
