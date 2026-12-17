import type { ColdEngineDispatch } from "@llamactl/core/residency/engine-forwarder";
import type { PeerSnapshot } from "@llamactl/core/workloadRuntime";

import { routingCatalog } from "@llamactl/core";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProxy } from "../../src/proxy/create-proxy.js";
import { dispatchPinnedPeerCold } from "../../src/proxy/peer-cold-client.js";
import { createPeerColdHandler, peerColdBodyDigest } from "../../src/residency/peer-cold.js";
import { mkdtempSync, readFileSync, rmSync } from "../../src/safe-fs.js";
import { hashToken } from "../../src/server/auth.js";
import { recordPeerDeclarationDenials } from "../../src/server/peer-declaration-denials.js";
import { generateSelfSignedCert } from "../../src/server/tls.js";

const token = "fixture-peer-cold-service";
const publicToken = "fixture-inference-only";
const artifactRevision = `sha256:${"a".repeat(64)}`;
const policyRevision = `sha256:${"b".repeat(64)}`;
const declared: ColdEngineDispatch["declaration"] = {
  id: "fixture/model",
  workload: "fixture-run",
  kind: "ModelRun",
  ownerNodeId: "worker-a",
  state: "cold",
  autoLoadEligible: true,
};
const completion = JSON.stringify({ model: declared.id, prompt: [1], max_tokens: 3 });
const resolveInput = {
  version: 1,
  requestId: "36161425-6687-4f18-8ac9-64559d56a4d3",
  owner: declared.ownerNodeId,
  model: declared.id,
  workload: declared.workload,
  artifactRevision,
  policyRevision,
  bodyDigest: peerColdBodyDigest(completion),
  path: "/v1/completions",
  budgetMs: 30_000,
};

function request(path: string, input: unknown, bearer = token, version = 1): Request {
  return new Request(`https://worker.invalid/_llamactl/peer-cold/v${String(version)}/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

test("a scoped peer receipt admits one exact request and refuses public credentials and replay", async () => {
  let invocations = 0;
  let now = 3000;
  const handle = createPeerColdHandler({
    nodeName: "worker-a",
    nowMs: () => now,
    credentials: [{ name: "gateway-a", tokenHash: hashToken(token), models: [declared.id] }],
    readDeclarations: () => [declared],
    bind: (entry, revision) => {
      expect(entry.id).toBe(declared.id);
      expect(revision).toEqual({ artifactRevision, policyRevision });
      return (input): Promise<Response> => {
        invocations++;
        expect(input.principal).toEqual({ service: "peer-cold", scope: "gateway-a" });
        expect(input.path).toBe("/v1/completions");
        expect(input.body).toBe(JSON.stringify({ model: declared.id, prompt: [1], max_tokens: 3 }));
        return Promise.resolve(new Response(null, { status: 204 }));
      };
    },
  });
  expect((await handle(request("resolve", resolveInput, publicToken))).status).toBe(401);
  const issued = await handle(request("resolve", resolveInput));
  expect(issued.status).toBe(200);
  const { receipt } = (await issued.json()) as { receipt: string };
  const input = { receipt, completion };
  expect((await handle(request("execute", input, publicToken))).status).toBe(401);
  const swapped = {
    ...input,
    completion: JSON.stringify({ model: declared.id, prompt: [2], max_tokens: 3 }),
  };
  expect((await handle(request("execute", swapped))).status).toBe(409);
  expect(invocations).toBe(0);
  expect((await handle(request("execute", input))).status).toBe(204);
  expect((await handle(request("execute", input))).status).toBe(409);
  expect((await handle(request("resolve", resolveInput))).status).toBe(409);
  expect(invocations).toBe(1);

  const fresh = await handle(
    request("resolve", { ...resolveInput, requestId: crypto.randomUUID() }),
  );
  const unused = (await fresh.json()) as { receipt: string };
  now += 15_001;
  expect((await handle(request("execute", { ...input, receipt: unused.receipt }))).status).toBe(
    409,
  );
  expect(invocations).toBe(1);
  for (let i = 0; i < 8; i++) {
    const accepted = await handle(
      request("resolve", { ...resolveInput, requestId: crypto.randomUUID() }),
    );
    expect(accepted.status).toBe(200);
  }
  const overflow = await handle(
    request("resolve", { ...resolveInput, requestId: crypto.randomUUID() }),
  );
  expect(overflow.status).toBe(429);
  expect(overflow.headers.get("retry-after")).toBe("1");
});

test("counted-chat receipts require a dedicated scope and exact version, path and canonical body", async () => {
  const chat = JSON.stringify({
    model: declared.id,
    messages: [{ role: "user", content: "one" }],
    max_tokens: 3,
    reasoning_effort: "low",
    chat_template_kwargs: { reasoning_effort: "low", enable_thinking: true },
  });
  const path = "/v1/chat/completions";
  const resolve = { ...resolveInput, version: 2, path, bodyDigest: peerColdBodyDigest(chat) };
  let sends = 0;
  const handle = createPeerColdHandler({
    nodeName: "worker-a",
    credentials: [
      { name: "gateway-completion", tokenHash: hashToken(publicToken), models: [declared.id] },
      {
        name: "gateway-chat",
        tokenHash: hashToken(token),
        models: [declared.id],
        chatModels: [declared.id],
      },
    ],
    readDeclarations: () => [declared],
    bind: (_entry, _revision, chatScope) => {
      expect(chatScope).toEqual({});
      return (input): Promise<Response> => {
        expect(input.path).toBe(path);
        expect(input.body).toBe(chat);
        sends++;
        return Promise.resolve(new Response(null, { status: 204 }));
      };
    },
  });
  expect((await handle(request("resolve", resolve, publicToken, 2))).status).toBe(403);
  expect((await handle(request("resolve", resolve))).status).toBe(400);
  expect(
    (await handle(request("resolve", { ...resolve, deploymentEpoch: "a".repeat(64) }, token, 2)))
      .status,
  ).toBe(503);
  const accepted = await handle(request("resolve", resolve, token, 2));
  expect(accepted.status).toBe(200);
  const { receipt, version } = (await accepted.json()) as { receipt: string; version: number };
  expect(version).toBe(2);
  const exact = { receipt, path, body: chat };
  expect((await handle(request("execute", exact, publicToken, 2))).status).toBe(409);
  expect((await handle(request("execute", { receipt, completion: chat }))).status).toBe(409);
  expect(
    (await handle(request("execute", { ...exact, path: "/v1/completions" }, token, 2))).status,
  ).toBe(400);
  expect((await handle(request("execute", { ...exact, body: chat + " " }, token, 2))).status).toBe(
    400,
  );
  expect(
    (await handle(request("execute", { ...exact, body: chat.replace("one", "two") }, token, 2)))
      .status,
  ).toBe(409);
  expect(sends).toBe(0);
  expect((await handle(request("execute", exact, token, 2))).status).toBe(204);
  expect((await handle(request("execute", exact, token, 2))).status).toBe(409);
  expect(sends).toBe(1);
});

test("text chat scope cannot authorize tools or consume a tool body through a text receipt", async () => {
  const body = JSON.stringify({
    model: declared.id,
    messages: [{ role: "user", content: "fixture tool" }],
    tools: [{ type: "function", function: { name: "fixture", parameters: { type: "object" } } }],
    max_tokens: 2,
    reasoning_effort: "minimal",
    chat_template_kwargs: { enable_thinking: false },
  });
  const path = "/v1/chat/completions";
  const textResolve = {
    ...resolveInput,
    version: 2,
    path,
    bodyDigest: peerColdBodyDigest(body),
  };
  let sends = 0;
  const handle = createPeerColdHandler({
    nodeName: "worker-a",
    credentials: [
      {
        name: "gateway-chat",
        tokenHash: hashToken(token),
        models: [declared.id],
        chatModels: [declared.id],
      },
    ],
    readDeclarations: () => [declared],
    bind: () => (): Promise<Response> => {
      sends++;
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  });
  const toolResolve = { ...textResolve, functionTools: true };
  expect((await handle(request("resolve", toolResolve, token, 2))).status).toBe(403);
  const accepted = await handle(request("resolve", textResolve, token, 2));
  expect(accepted.status).toBe(200);
  const { receipt } = (await accepted.json()) as { receipt: string };
  expect((await handle(request("execute", { receipt, path, body }, token, 2))).status).toBe(409);
  expect(sends).toBe(0);
});

test("an accepted peer execution with an incomplete non-stream response is unknown and never retried", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-peer-reply-loss-"));
  let server: Bun.Server<undefined> | undefined;
  let submissions = 0;
  try {
    const cert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: { cert: cert.certPem, key: readFileSync(cert.keyPath, "utf8") },
      fetch(req): Response {
        if (new URL(req.url).pathname.endsWith("/resolve")) {
          return Response.json({ version: 1, receipt: crypto.randomUUID() });
        }
        submissions++;
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(controller): void {
              controller.enqueue(encoder.encode('{"incomplete":'));
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    const input = {
      node: {
        name: declared.ownerNodeId,
        endpoint: server.url.origin,
        certificate: cert.certPem,
        certificateFingerprint: cert.fingerprint,
      },
      serviceCredential: token,
      declaration: {
        ...declared,
        model: declared.id,
        artifactRevision,
        policyRevision,
      },
      path: "/v1/completions" as const,
      body: { model: declared.id, prompt: [1] },
      deadlineMs: Date.now() + 700,
      signal: new AbortController().signal,
    };
    const older = await dispatchPinnedPeerCold({
      ...input,
      path: "/v1/chat/completions",
      stillSelected: () => Promise.resolve(true),
    });
    expect(older.status).toBe(503);
    expect(submissions).toBe(0);
    const stopped = await dispatchPinnedPeerCold({
      ...input,
      stillSelected: () => Promise.resolve(false),
    });
    expect(stopped.status).toBe(503);
    expect(submissions).toBe(0);

    const failed = await dispatchPinnedPeerCold({
      ...input,
      deadlineMs: Date.now() + 700,
      stillSelected: () => Promise.resolve(true),
    });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ error: { code: "peer_cold_outcome_unknown" } });
    expect(submissions).toBe(1);
  } finally {
    if (server !== undefined) await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a declarative gateway rechecks membership before Execute and presents only the owner service credential", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-peer-membership-change-"));
  let server: Bun.Server<undefined> | undefined;
  let member = true;
  const calls: { stage: string; authorization: string | null }[] = [];
  try {
    const cert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: { cert: cert.certPem, key: cert.keyPem },
      fetch(req): Response {
        const stage = new URL(req.url).pathname.split("/").at(-1) ?? "";
        calls.push({ stage, authorization: req.headers.get("authorization") });
        member = false;
        return stage === "resolve"
          ? Response.json({ version: 1, receipt: crypto.randomUUID() })
          : Response.json({ id: "forbidden-execute" });
      },
    });
    const peer = {
      id: declared.ownerNodeId,
      endpoint: server.url.origin,
      certificate: cert.certPem,
      fingerprint: cert.fingerprint,
      token: publicToken,
    };
    const now = Date.now();
    const snapshots = new Map<string, PeerSnapshot>([
      [
        peer.id,
        {
          fetchedAt: now,
          pressure: "NORMAL",
          workloads: [],
          declaredProvenance: {
            schemaVersion: 1,
            entries: [
              {
                id: declared.id,
                ownerNodeId: declared.ownerNodeId,
                workload: declared.workload,
                kind: "ModelRun",
                state: "cold",
                artifactRevision,
                policyRevision,
              },
            ],
          },
        },
      ],
    ]);
    recordPeerDeclarationDenials(new Map(), [peer], new Set(), snapshots);
    const proxy = createProxy({
      env: { LLAMACTL_UNIFIED_PROXY: "1" },
      peers: [],
      nodeId: "gateway",
      now: () => now,
      peerSnapshots: snapshots,
      peerCold: {
        models: [declared.id],
        credentialFor: () => token,
        inventory: { peers: [peer], localNodeId: "gateway", current: () => member },
      },
      catalog: () => routingCatalog.buildRouteCatalog({ routes: [], nodeId: "gateway", now }),
    });
    const response = await proxy.handleRequest(
      new Request("http://gateway.invalid/v1/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${publicToken}`, "content-type": "application/json" },
        body: completion,
      }),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "peer_cold_owner_unavailable" } });
    expect(calls).toEqual([{ stage: "resolve", authorization: `Bearer ${token}` }]);
  } finally {
    await server?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
