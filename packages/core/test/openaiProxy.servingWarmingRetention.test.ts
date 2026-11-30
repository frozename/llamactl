import { afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedEnv } from "../src/types.js";

import { writeModelHostState } from "../src/engines/state.js";
import { resolveEnv } from "../src/env.js";
import { openaiProxy } from "../src/index.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

// #367 RED pins: expired warming records must be swept without evicting live
// records. The record-count accessor lands with the fix; the namespace lookup
// keeps this file typechecking at base, where the pin fails by assertion
// instead of an import or type error.

const originalFetch = globalThis.fetch;

const DEFAULT_PORT = 18990;

let nextFixturePort = 18900;
const fixturePort = (): number => {
  nextFixturePort += 1;
  return nextFixturePort;
};

type ServingReadinessTestOverrides = {
  now?: () => number;
};

let clock = 1_000_000;

afterEach(() => {
  globalThis.fetch = originalFetch;
  const seam = (openaiProxy as unknown as Record<string, unknown>)[
    "__setOpenAIProxyServingReadinessForTests"
  ] as ((value: ServingReadinessTestOverrides | null) => void) | undefined;
  seam?.(null);
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
});

function tempEnv(): {
  env: ResolvedEnv;
  dir: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-openai-proxy-warming-retention-"));
  return {
    env: resolveEnv({
      DEV_STORAGE: dir,
      LOCAL_AI_RUNTIME_DIR: dir,
      LLAMA_CPP_MODELS: join(dir, "models"),
      LLAMA_CPP_PORT: String(DEFAULT_PORT),
    }),
    dir,
    cleanup: (): void => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeModelHost(resolved: ResolvedEnv, name: string, alias: string, port: number): void {
  writeModelHostState(
    {
      kind: "ModelHost",
      engine: "llamacpp",
      pid: process.pid,
      host: "127.0.0.1",
      port,
      modelAliases: [alias],
      startedAt: "2026-11-14T00:00:00.000Z",
      readiness: { path: "/ready" },
    },
    { name },
    resolved,
  );
}

// Every fixture host is warming: readiness fails with 503 no matter which port
// the rewritten ModelHost moves to, so every pin records a warming outcome.
function installProxyFetchStub(): void {
  const stub = ((input: Request | URL | string): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    if (parsed.pathname === "/ready") {
      return Promise.resolve(Response.json({ status: "loading" }, { status: 503 }));
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  }) as unknown as typeof fetch;
  globalThis.fetch = stub;
}

function installClock(): void {
  clock = 1_000_000;
  const fn = (openaiProxy as unknown as Record<string, unknown>)[
    "__setOpenAIProxyServingReadinessForTests"
  ] as ((value: ServingReadinessTestOverrides | null) => void) | undefined;
  expect(typeof fn).toBe("function");
  fn!({ now: () => clock });
}

function servingRouteReadinessTtlMs(): number {
  const value = (openaiProxy as unknown as Record<string, unknown>)[
    "SERVING_ROUTE_READINESS_TTL_MS"
  ];
  expect(typeof value).toBe("number");
  const ttlMs = value as number;
  expect(ttlMs).toBeGreaterThan(0);
  return ttlMs;
}

function servingWarmingRecordCount(): number {
  const fn = (openaiProxy as unknown as Record<string, unknown>)[
    "__getOpenAIProxyServingWarmingRecordCountForTests"
  ] as (() => number) | undefined;
  expect(typeof fn).toBe("function");
  return fn!();
}

function servingWarmingModelIds(): Set<string> {
  const fn = (openaiProxy as unknown as Record<string, unknown>)["servingWarmingModelIds"] as
    | (() => Iterable<string>)
    | undefined;
  expect(typeof fn).toBe("function");
  return new Set(fn!());
}

const chatCompletionsRequest = (model: string): Request =>
  new Request("http://x/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });

const pinModel = (model: string, env: ResolvedEnv): Promise<Response> =>
  openaiProxy.proxyOpenAI(chatCompletionsRequest(model), env);

test("expired warming records for models that left the route map are swept (#367)", async () => {
  const t = tempEnv();
  try {
    installClock();
    const ttlMs = servingRouteReadinessTtlMs();
    installProxyFetchStub();

    for (let i = 0; i < 6; i += 1) {
      writeModelHost(t.env, "cycle-host", `cycle-model-${String(i)}`, fixturePort());
      clock += ttlMs + 1;
      const res = await pinModel(`cycle-model-${String(i)}`, t.env);
      expect(res.status).toBe(503);
    }

    expect(servingWarmingRecordCount()).toBe(1);
    const ids = servingWarmingModelIds();
    expect(ids.size).toBe(1);
    expect(ids.has("cycle-model-5")).toBe(true);
  } finally {
    t.cleanup();
  }
});

test("an unexpired warming record survives the sweep", async () => {
  const t = tempEnv();
  try {
    installClock();
    const ttlMs = servingRouteReadinessTtlMs();
    const t0 = clock;
    writeModelHost(t.env, "a-host", "a-model", fixturePort());
    writeModelHost(t.env, "b-host", "b-model", fixturePort());
    installProxyFetchStub();

    const firstA = await pinModel("a-model", t.env);
    expect(firstA.status).toBe(503);
    const firstB = await pinModel("b-model", t.env);
    expect(firstB.status).toBe(503);
    expect(servingWarmingRecordCount()).toBe(2);

    clock = t0 + Math.floor(ttlMs / 2);
    writeModelHost(t.env, "c-host", "c-model", fixturePort());
    const firstC = await pinModel("c-model", t.env);
    expect(firstC.status).toBe(503);
    expect(servingWarmingRecordCount()).toBe(3);

    clock = t0 + ttlMs + 1;
    const secondC = await pinModel("c-model", t.env);
    expect(secondC.status).toBe(503);
    expect(servingWarmingRecordCount()).toBe(1);

    const ids = servingWarmingModelIds();
    expect(ids.has("c-model")).toBe(true);
    expect(ids.has("a-model")).toBe(false);
    expect(ids.has("b-model")).toBe(false);
  } finally {
    t.cleanup();
  }
});
