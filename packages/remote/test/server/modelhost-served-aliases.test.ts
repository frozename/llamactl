import type { spawn as nodeSpawn } from "node:child_process";

import { openaiProxy } from "@llamactl/core";
import { readModelHostState } from "@llamactl/core/engines/state";
import { resolveEnv } from "@llamactl/core/env";
import { listLocalRoutes } from "@llamactl/core/workloadRuntime";
import { afterEach, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  createManagedProfileDemandGateway,
  type ManagedProfileDemandOwner,
} from "../../src/proxy/managed-profile-demand-gateway.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { startModelHost } from "../../src/server/modelhost.js";

const WORKLOAD = "gufo-qwen4";
const REL = "Qwen4-35B-A3B-GGUF/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
});

interface StartedHost {
  resolved: ReturnType<typeof resolveEnv>;
  cleanup: () => void;
}

async function startLlamacppHost(extraArgs: string[]): Promise<StartedHost> {
  const tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-served-ids-"));
  const workloadsDir = join(tmp, "workloads");
  const runtimeDir = join(tmp, "runtime");
  const modelsDir = join(tmp, "models");
  const binary = join(tmp, "llama-server-fork-pristine");
  mkdirSync(workloadsDir, { recursive: true });
  mkdirSync(modelsDir, { recursive: true });
  writeFileSync(binary, "#!/bin/sh\nexit 0\n");
  const spawn = mock((..._args: Parameters<typeof nodeSpawn>) => ({ pid: process.pid }) as const);
  const result = await startModelHost({
    key: { name: WORKLOAD },
    manifest: {
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name: WORKLOAD },
      spec: {
        engine: "llamacpp",
        node: "local",
        enabled: true,
        binary,
        endpoint: { host: "127.0.0.1", port: 18131 },
        hostedModels: [{ rel: REL }],
        extraArgs,
        restartPolicy: "Always",
        timeoutSeconds: 60,
      },
    },
    workloadsDir,
    runtimeDir,
    env: {
      ...process.env,
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMA_CPP_MODELS: modelsDir,
    },
    spawn: spawn as unknown as typeof nodeSpawn,
    probeReady: () => Promise.resolve({ ready: true, modelIds: [] }),
  });
  if (!result.ok) throw new Error(result.error ?? "modelhost start failed");
  return {
    resolved: resolveEnv({
      DEV_STORAGE: tmp,
      LOCAL_AI_RUNTIME_DIR: runtimeDir,
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMA_CPP_MODELS: modelsDir,
      HOME: process.env["HOME"] ?? "/tmp",
      PATH: process.env["PATH"] ?? "",
    }),
    cleanup: (): void => {
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function installUpstream(): { url: string }[] {
  const calls: { url: string }[] = [];
  globalThis.fetch = ((input: Request | URL | string) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url });
    return Promise.resolve(Response.json({ ok: true }));
  }) as unknown as typeof fetch;
  return calls;
}

function chatRequest(model: string): Request {
  return new Request("http://agent.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });
}

function embeddingsRequest(model: string): Request {
  return new Request("http://agent.test/v1/embeddings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, input: "hi" }),
  });
}

async function expectAliasRouted(
  resolved: StartedHost["resolved"],
  alias: string,
  path: "/v1/chat/completions" | "/v1/embeddings" = "/v1/chat/completions",
): Promise<void> {
  const calls = installUpstream();
  const request = path === "/v1/embeddings" ? embeddingsRequest(alias) : chatRequest(alias);
  const response = await openaiProxy.proxyOpenAI(request, resolved);
  expect(response.status).toBe(200);
  expect(calls.map((call) => call.url)).toContain(`http://127.0.0.1:18131${path}`);
}

function expectAdvertisedAndRouted(resolved: StartedHost["resolved"], ids: string[]): void {
  expect(readModelHostState({ name: WORKLOAD }, resolved)?.modelAliases).toEqual(ids);
  expect(listLocalRoutes(resolved).map((route) => route.model)).toEqual(ids);
  expect(openaiProxy.listOpenAIModels(resolved).data.map((model) => model.id)).toEqual(ids);
}

test("a llamacpp ModelHost advertises and routes --alias ids in separate and equals forms", async () => {
  const host = await startLlamacppHost(["--alias", "qwen4-chat", "--alias=qwen4-inline"]);
  try {
    const ids = [REL, basename(REL), "qwen4-chat", "qwen4-inline"];
    expectAdvertisedAndRouted(host.resolved, ids);
    await expectAliasRouted(host.resolved, "qwen4-chat");
    await expectAliasRouted(host.resolved, "qwen4-inline");
    await expectAliasRouted(host.resolved, "qwen4-inline", "/v1/embeddings");
  } finally {
    host.cleanup();
  }
});

test("a Gufo-shim ModelHost advertises and routes every --served-model-name", async () => {
  const host = await startLlamacppHost([
    "--served-model-name",
    "qwen4-35b-a3b",
    "--served-model-name=qwen4-35b-a3b-long",
  ]);
  try {
    const ids = [REL, basename(REL), "qwen4-35b-a3b", "qwen4-35b-a3b-long"];
    expectAdvertisedAndRouted(host.resolved, ids);
    await expectAliasRouted(host.resolved, "qwen4-35b-a3b");
    await expectAliasRouted(host.resolved, "qwen4-35b-a3b-long");
  } finally {
    host.cleanup();
  }
});

test("a managed demand binding whose alias is a served ModelHost id becomes ready", async () => {
  const alias = "qwen4-35b-a3b";
  const host = await startLlamacppHost(["--served-model-name", alias]);
  try {
    const owner: ManagedProfileDemandOwner = {
      readState: () =>
        Promise.resolve({
          ownerNodeId: "local",
          ledger: "available",
          profile: { kind: "selected", profile: "qwen4" },
          claims: [{ workload: WORKLOAD, state: "resident" }],
          leases: [{ workload: WORKLOAD, phase: "open" }],
        }),
      apply: () => Promise.reject(new Error("profile already resident")),
      hasServingModel: (model) =>
        Promise.resolve(
          openaiProxy.listOpenAIModels(host.resolved).data.filter((entry) => entry.id === model)
            .length === 1,
        ),
      chat: (req) =>
        Promise.resolve(
          new Response(req.body, { headers: { "content-type": "application/json" } }),
        ),
    };
    const gateway = createManagedProfileDemandGateway({
      bindings: [{ alias, ownerNodeId: "local", profile: "qwen4", workload: WORKLOAD }],
      ownerFor: (ownerNodeId) => (ownerNodeId === "local" ? owner : undefined),
      fallback: () => new Response(null, { status: 599 }),
      limits: { waitMs: 25 },
    });

    const response = await gateway(chatRequest(alias));

    expect(response.status).toBe(200);
  } finally {
    host.cleanup();
  }
});
