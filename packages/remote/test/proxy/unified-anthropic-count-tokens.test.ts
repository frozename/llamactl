// Part of #557.
import type { ResolvedEnv } from "@llamactl/core/types";

import { openaiProxy, routingCapabilities, routingCatalog } from "@llamactl/core";
import { resolveEnv } from "@llamactl/core/env";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type BackendExecutor,
  type BackendExecutorDescription,
  createProxy,
} from "../../src/proxy/create-proxy.js";
import { mkdirSync, mkdtempSync, rmSync } from "../../src/safe-fs.js";

const MODEL = "arm-model";
const OSMOS_DEPLOYMENT = "deploy/ext-osmos/arm";
const LEGACY_DEPLOYMENT = "deploy/ext-llama/arm";

const MESSAGES_BODY = {
  model: MODEL,
  messages: [{ role: "user", content: "hi" }],
};

const ANTHROPIC_MESSAGES_BODY = {
  ...MESSAGES_BODY,
  max_tokens: 8,
};

interface RecordedCall {
  deploymentId: string;
  operation: string;
  ingressProtocol: string;
}

let sandbox: string | undefined;
let resolved: ResolvedEnv;

function fx(): string {
  if (sandbox === undefined) throw new Error("count-tokens fixture not started");
  return sandbox;
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "llamactl-anthropic-count-tokens-"));
  mkdirSync(join(sandbox, "dev-storage"), { recursive: true });
  mkdirSync(join(sandbox, "runtime"), { recursive: true });
  resolved = resolveEnv({
    DEV_STORAGE: join(sandbox, "dev-storage"),
    LOCAL_AI_RUNTIME_DIR: join(sandbox, "runtime"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(sandbox, "none.tsv"),
    LLAMA_CPP_HOST: "127.0.0.1",
    LLAMA_CPP_PORT: "1",
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? "/tmp",
  });
});

afterAll(() => {
  if (sandbox !== undefined) rmSync(sandbox, { recursive: true, force: true });
  sandbox = undefined;
});

function armAd(arm: "osmos" | "legacy"): routingCatalog.RouteAdvertisementV1 {
  const osmos = arm === "osmos";
  const owner = osmos ? "ext-osmos" : "ext-llama";
  return {
    schemaVersion: 1,
    routeId: `route/${owner}/arm`,
    deploymentId: `deploy/${owner}/arm`,
    backendId: `backend/${owner}/arm`,
    ownerNodeId: owner,
    publicModelIds: [MODEL],
    upstreamModelId: MODEL,
    backendKind: "cloud-api",
    transport: "cloud-direct",
    endpoint: "https://api.invalid/v1",
    capabilities: osmos
      ? routingCapabilities.LIBOSMOS_PROXY_CAPABILITIES
      : routingCapabilities.LEGACY_PROXY_CAPABILITIES,
    modelRevision: routingCatalog.UNKNOWN_REVISION,
    deploymentEpoch: routingCatalog.UNKNOWN_REVISION,
    adapterRevision: routingCatalog.UNKNOWN_REVISION,
    policyRevision: routingCatalog.UNKNOWN_REVISION,
    weight: 1,
    draining: false,
    priority: 0,
  };
}

function buildCatalog(arms: readonly ("osmos" | "legacy")[]): routingCatalog.RouteCatalog {
  const catalog = routingCatalog.buildRouteCatalog({ routes: [], nodeId: "node1" });
  for (const arm of arms) {
    expect(routingCatalog.addCatalogAdvertisement(catalog, armAd(arm)).accepted).toBe(true);
  }
  expect(routingCatalog.catalogCandidatesFor(catalog, MODEL)).toHaveLength(arms.length);
  return catalog;
}

function recordingExecutor(deploymentId: string, calls: RecordedCall[]): BackendExecutor {
  return {
    describe: (): BackendExecutorDescription => ({
      id: `record-${deploymentId}`,
      backendKinds: [],
      transports: [],
    }),
    execute: (envelope): Promise<Response> => {
      calls.push({
        deploymentId,
        operation: envelope.operation,
        ingressProtocol: envelope.ingressProtocol,
      });
      return Promise.resolve(Response.json({ ok: true }));
    },
    cancel: () => false,
    drain: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
}

function recordingProxy(catalog: routingCatalog.RouteCatalog): {
  proxy: ReturnType<typeof createProxy>;
  calls: RecordedCall[];
} {
  expect(openaiProxy.defaultTargetModelIds(resolved).has(MODEL)).toBe(false);
  const calls: RecordedCall[] = [];
  const proxy = createProxy({
    env: { LLAMACTL_UNIFIED_PROXY: "1" },
    resolved: () => resolved,
    catalog: () => catalog,
    executor: recordingExecutor("default", calls),
    acquireExecutor: (candidate) => recordingExecutor(candidate.advertisement.deploymentId, calls),
  });
  return { proxy, calls };
}

function post(
  proxy: ReturnType<typeof createProxy>,
  path: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return proxy.handleRequest(
    new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("unified Anthropic count_tokens dispatch", () => {
  test("CT1: OSMOS-only refuses count_tokens as an Anthropic invalid_request_error", async () => {
    const catalog = buildCatalog(["osmos"]);
    const { proxy, calls } = recordingProxy(catalog);

    const response = await post(proxy, "/v1/messages/count_tokens", MESSAGES_BODY);

    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      type?: string;
      error?: { type?: string; message?: string };
    };
    expect(body.type).toBe("error");
    expect(body.error?.type).toBe("invalid_request_error");
    expect(body.error?.message).toContain("unsupported-operation");
    expect(calls).toEqual([]);
  });

  test("CT2: two-arm count_tokens dispatches to LEGACY as anthropic count-tokens", async () => {
    const catalog = buildCatalog(["osmos", "legacy"]);
    const { proxy, calls } = recordingProxy(catalog);

    await post(proxy, "/v1/messages/count_tokens", MESSAGES_BODY);

    expect(calls).toEqual([
      {
        deploymentId: LEGACY_DEPLOYMENT,
        operation: "count-tokens",
        ingressProtocol: "anthropic-messages",
      },
    ]);
  });

  test("CT3: two-arm count_tokens with a query string still dispatches to LEGACY", async () => {
    const catalog = buildCatalog(["osmos", "legacy"]);
    const { proxy, calls } = recordingProxy(catalog);

    await post(proxy, "/v1/messages/count_tokens?beta=true", MESSAGES_BODY);

    expect(calls).toEqual([
      {
        deploymentId: LEGACY_DEPLOYMENT,
        operation: "count-tokens",
        ingressProtocol: "anthropic-messages",
      },
    ]);
  });

  test("G1: OSMOS messages dispatches as anthropic generate", async () => {
    const catalog = buildCatalog(["osmos"]);
    const { proxy, calls } = recordingProxy(catalog);

    await post(proxy, "/v1/messages", ANTHROPIC_MESSAGES_BODY);

    expect(calls).toEqual([
      {
        deploymentId: OSMOS_DEPLOYMENT,
        operation: "generate",
        ingressProtocol: "anthropic-messages",
      },
    ]);
  });

  test("G2: OSMOS chat completions dispatches as openai generate", async () => {
    const catalog = buildCatalog(["osmos"]);
    const { proxy, calls } = recordingProxy(catalog);

    await post(proxy, "/v1/chat/completions", MESSAGES_BODY);

    expect(calls).toEqual([
      {
        deploymentId: OSMOS_DEPLOYMENT,
        operation: "generate",
        ingressProtocol: "openai-chat",
      },
    ]);
  });

  test("G3: two-arm tokenize dispatches to LEGACY as openai count-tokens", async () => {
    const catalog = buildCatalog(["osmos", "legacy"]);
    const { proxy, calls } = recordingProxy(catalog);

    await post(proxy, "/v1/tokenize", MESSAGES_BODY);

    expect(calls).toEqual([
      {
        deploymentId: LEGACY_DEPLOYMENT,
        operation: "count-tokens",
        ingressProtocol: "openai-chat",
      },
    ]);
  });

  test("G4: two-arm embeddings dispatches to LEGACY as embed", async () => {
    const catalog = buildCatalog(["osmos", "legacy"]);
    const { proxy, calls } = recordingProxy(catalog);

    await post(proxy, "/v1/embeddings", { model: MODEL, input: "hi" });

    expect(calls).toEqual([
      {
        deploymentId: LEGACY_DEPLOYMENT,
        operation: "embed",
        ingressProtocol: "openai-chat",
      },
    ]);
  });
});
