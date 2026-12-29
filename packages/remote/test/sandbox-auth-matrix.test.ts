import type { AgentConfig, AgentWorkerRpc } from "@llamactl/core/config/agent-config";

import { sandboxConfigReader, saveAgentConfig } from "@llamactl/core/config/agent-config";
import { managedRuntimeMarker } from "@llamactl/core/residency/managed-runtime";
import { initTRPC } from "@trpc/server";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { stringify } from "yaml";

import type { ClientWebSocketConstructor } from "../src/tunnel/index.js";

import { openResidencyOperationStore } from "../src/residency/store.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { generateToken, hashToken } from "../src/server/auth.js";
import { requireSandboxClaims, type SandboxRequestContext } from "../src/server/sandbox-auth.js";
import {
  handleSandboxRequest,
  type RunningAgent,
  type StartAgentOptions,
  startAgentServer,
} from "../src/server/serve.js";
import { generateSelfSignedCert } from "../src/server/tls.js";

const primary = generateToken();
const named = generateToken();
const worker = generateToken();
const tunnel = generateToken();
const peer = generateToken();
const credentials = {
  primary: primary.token,
  named: named.token,
  worker: worker.token,
  sandbox: "ll_sbx_" + randomBytes(24).toString("base64url"),
  unknown: "ll_sbx_" + randomBytes(24).toString("base64url"),
  peer: peer.token,
  none: undefined,
};

const client = {
  id: "ci",
  tokenHash: hashToken(credentials.sandbox),
  priorityCap: 2,
  maintenance: false,
};
const otherClient = { ...client, id: "other", tokenHash: hashToken("other") };
const workerSettings: AgentWorkerRpc = {
  versions: [{ major: 1, minor: 0 }],
  serviceCredentials: [
    {
      serviceId: "fixture",
      operations: ["catalog"],
      models: ["fixture.gguf"],
      deployments: [],
      tenants: ["local"],
      credentialScopeId: "local",
      tokenHash: worker.hash,
    },
  ],
};

let dir: string;
let cert: Awaited<ReturnType<typeof generateSelfSignedCert>>;
let agent: RunningAgent;
let stopAgent = (): Promise<void> => Promise.resolve();
const previousStore = process.env["LLAMACTL_RESIDENCY_STORE"];

function sandboxBlock(clients = [client, otherClient]): NonNullable<AgentConfig["sandbox"]> {
  return {
    enabled: true,
    cellRoot: join(dir, "cell"),
    imageAllowlist: [`registry.example/sandbox@sha256:${"a".repeat(64)}`],
    leaseDatabasePath: join(dir, "state", "leases.sqlite"),
    execTokenKeyFile: join(dir, "keys", "exec"),
    pool: { name: "inference", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
    admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
    clients,
    dataPlane: [
      {
        flavour: "linux-container",
        host: "worker.example",
        port: 22,
        user: "cell",
        hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
      },
    ],
  };
}

function agentConfig(sandbox: NonNullable<AgentConfig["sandbox"]>): AgentConfig {
  return {
    apiVersion: "llamactl/v1",
    kind: "AgentConfig",
    nodeName: "fixture",
    bindHost: "127.0.0.1",
    port: 7843,
    certPath: cert.certPath,
    keyPath: cert.keyPath,
    fingerprint: cert.fingerprint,
    tokenHash: hashToken("different-operator-in-file"),
    sandbox,
  };
}

function fixtureAgent(overrides: Partial<StartAgentOptions>): RunningAgent {
  return startAgentServer({
    tokenHash: primary.hash,
    tls: { certPath: cert.certPath, keyPath: cert.keyPath },
    advertiseMdns: false,
    onAuthenticated: () => undefined,
    ...overrides,
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-sandbox-auth-"));
  process.env["LLAMACTL_RESIDENCY_STORE"] = join(dir, "residency.sqlite");
  openResidencyOperationStore({ path: join(dir, "residency.sqlite") }).close();
  cert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
  const path = join(dir, "matrix.yaml");
  saveAgentConfig(agentConfig(sandboxBlock()), path);
  agent = fixtureAgent({
    sandbox: sandboxConfigReader(path),
    bearerTokens: () => [{ name: "named", tokenHash: named.hash }],
    workerRpc: { workerId: "fixture", settings: () => workerSettings },
    tunnelCentral: { expectedBearerHash: tunnel.hash },
    tunnelJournalPath: join(dir, "matrix-tunnel.jsonl"),
  });
  stopAgent = agent.stop;
});

afterAll(async () => {
  try {
    await stopAgent();
  } finally {
    if (previousStore === undefined)
      Reflect.deleteProperty(process.env, "LLAMACTL_RESIDENCY_STORE");
    else process.env["LLAMACTL_RESIDENCY_STORE"] = previousStore;
    rmSync(dir, { recursive: true, force: true });
  }
});

type Credential = keyof typeof credentials;
type Method = "GET" | "POST";
type Status = 200 | 400 | 401 | 403 | 405 | 412;
type Probe = readonly [Credential, Method, string, Status];

function fetchAgent(
  running: RunningAgent,
  credential: Credential,
  method: Method,
  path: string,
  body?: unknown,
): Promise<Response> {
  const headers = new Headers();
  const token = credentials[credential];
  if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("content-type", "application/json");
  return fetch(running.url + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    tls: { ca: cert.certPem },
  });
}

// Use the gateway-worker-contract raw TLS probe so the client preserves the path spelling.
function rawStatus(running: RunningAgent, path: string, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(
      {
        host: "127.0.0.1",
        port: Number(new URL(running.url).port),
        ca: cert.certPem,
        checkServerIdentity: () => undefined,
      },
      () => {
        socket.write(
          `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n` +
            "Connection: close\r\n\r\n",
        );
      },
    );
    let out = "";
    socket.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    socket.on("end", () => {
      resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(out)?.[1] ?? 0));
    });
    socket.on("error", reject);
    socket.setTimeout(2000, () => socket.destroy(new Error("timed out waiting for HTTP status")));
  });
}

const sandboxProbes: readonly Probe[] = [
  ["sandbox", "GET", "/trpc/env", 401],
  ["sandbox", "GET", "/trpc/inferenceRpc.catalog", 401],
  ["sandbox", "GET", "/trpc/sandbox.acquire,env?batch=1", 401],
  ["sandbox", "GET", "/trpc/sandbox.list%2Cenv?batch=1", 401],
  ["sandbox", "GET", "/trpc//sandbox.acquire", 401],
  ["sandbox", "GET", "/trpc/sandbox.acquire/", 401],
  ["sandbox", "GET", "/trpc/sandbox.list%252Csandbox.acquire", 401],
  ["sandbox", "GET", "/trpcsandbox.acquire", 401],
  ["sandbox", "GET", "/metrics", 401],
  ["sandbox", "GET", "/v1/models", 401],
  ["sandbox", "GET", "/health", 401],
  ["sandbox", "GET", "/tunnel", 401],
  ["sandbox", "POST", "/agent/update", 401],
  ["sandbox", "POST", "/agent/rollback", 401],
  ["sandbox", "POST", "/tunnel-relay/x", 401],
  ["sandbox", "GET", "/trpc/sandbox.acquire", 405],
  ["sandbox", "GET", "/trpc/sandbox.list", 412],
  ["sandbox", "GET", "/trpc/sandbox.operatorOffer", 403],
  ["sandbox", "GET", "/trpc/sandbox.list,sandbox.acquire?batch=1", 400],
  ["sandbox", "GET", "/trpc/sandbox.list%2Csandbox.acquire?batch=1", 400],
  ["sandbox", "GET", "/trpc/%73andbox.acquire", 405],
  ["sandbox", "GET", "/trpc/x/../sandbox.acquire", 405],
  ["sandbox", "GET", "/trpc/x/%2e%2e/sandbox.acquire", 405],
];

const operatorProbes: readonly (readonly [Method, string, Status])[] = [
  ["POST", "/trpc/sandbox.acquire", 403],
  ["GET", "/trpc/sandbox.renew", 403],
  ["GET", "/trpc/sandbox.release", 403],
  ["GET", "/trpc/sandbox.list,sandbox.acquire?batch=1", 403],
  ["GET", "/trpc/sandbox.list%2Csandbox.acquire?batch=1", 403],
  ["GET", "/trpc/sandbox.list%252Csandbox.acquire", 403],
  ["GET", "/trpc/%73andbox.acquire", 403],
  ["GET", "/trpc//sandbox.acquire", 403],
  ["GET", "/trpc/sandbox.acquire/", 403],
  ["GET", "/trpc/x/../sandbox.acquire", 403],
  ["GET", "/trpc/x/%2e%2e/sandbox.acquire", 403],
  ["GET", "/trpcsandbox.acquire", 403],
  ["GET", "/trpc/env,sandbox.release?batch=1", 403],
  ["GET", "/trpc/sandbox.list", 412],
  ["POST", "/trpc/sandbox.drain", 412],
  ["GET", "/trpc/sandbox.operatorOffer", 200],
  ["POST", "/trpc/sandbox.operatorOffer", 405],
  ["GET", "/trpc/sandbox.operatorOffer,sandbox.acquire?batch=1", 403],
  ["GET", "/trpc/sandbox.list,sandbox.drain?batch=1", 400],
];

const probes: readonly Probe[] = [
  ...sandboxProbes,
  ...operatorProbes.flatMap(([method, path, status]): Probe[] => [
    ["primary", method, path, status],
    ["named", method, path, status],
  ]),
  ["primary", "GET", "/trpc/env", 200],
  ["worker", "GET", "/trpc/sandbox.acquire", 401],
  ["none", "GET", "/trpc/sandbox.acquire", 401],
  ["unknown", "GET", "/trpc/sandbox.list", 401],
];

const rawPaths = new Set([
  "/trpc//sandbox.acquire",
  "/trpc/x/../sandbox.acquire",
  "/trpc/x/%2e%2e/sandbox.acquire",
]);

for (const [credential, method, path, expected] of probes) {
  test(`${credential} ${method} ${path} → ${String(expected)}`, async () => {
    const token = credentials[credential];
    const status =
      rawPaths.has(path) && token !== undefined
        ? await rawStatus(agent, path, token)
        : (await fetchAgent(agent, credential, method, path, method === "POST" ? {} : undefined))
            .status;
    expect([credential, method, path, status]).toEqual([credential, method, path, expected]);
  });
}

const disabledOffer = { result: { data: { published: false, reason: "disabled" } } };

async function operatorOfferBody(running: RunningAgent): Promise<unknown> {
  const response = await fetchAgent(running, "primary", "GET", "/trpc/sandbox.operatorOffer");
  expect(response.status).toBe(200);
  return await response.json();
}

test("the operator offer read answers disabled while no sandbox service is published", async () => {
  expect(await operatorOfferBody(agent)).toEqual(disabledOffer);
});

const disabledCases: readonly (readonly [string, Partial<StartAgentOptions>])[] = [
  ["absent", {}],
  ["disabled", { sandbox: () => ({ enabled: false }) }],
  [
    "throwing",
    {
      sandbox: (): never => {
        throw new Error("fixture read failure");
      },
    },
  ],
];

for (const [label, opts] of disabledCases) {
  test(`${label} sandbox reader still reserves the credential prefix and procedure namespace`, async () => {
    const running = fixtureAgent(opts);
    try {
      expect((await fetchAgent(running, "sandbox", "GET", "/trpc/sandbox.list")).status).toBe(401);
      expect((await fetchAgent(running, "primary", "GET", "/trpc/env")).status).toBe(200);
      expect((await fetchAgent(running, "primary", "GET", "/trpc/sandbox.acquire")).status).toBe(
        403,
      );
      expect(await operatorOfferBody(running)).toEqual(disabledOffer);
    } finally {
      await running.stop();
    }
  });
}

function sandboxStatus(running: RunningAgent): Promise<number> {
  return fetchAgent(running, "sandbox", "GET", "/trpc/sandbox.list").then(({ status }) => status);
}

test("one sandboxConfigReader observes revocation, re-addition, disablement and invalid YAML", async () => {
  const path = join(dir, "reload.yaml");
  const config = agentConfig(sandboxBlock());
  saveAgentConfig(config, path);
  const running = fixtureAgent({ sandbox: sandboxConfigReader(path) });
  try {
    expect(await sandboxStatus(running)).toBe(412);
    saveAgentConfig(agentConfig(sandboxBlock([otherClient])), path);
    expect(await sandboxStatus(running)).toBe(401);
    saveAgentConfig(config, path);
    expect(await sandboxStatus(running)).toBe(412);
    saveAgentConfig(agentConfig({ enabled: false }), path);
    expect(await sandboxStatus(running)).toBe(401);
    saveAgentConfig(config, path);
    expect(await sandboxStatus(running)).toBe(412);
    writeFileSync(path, stringify({ ...config, sandbox: { enabled: true, clients: [client] } }));
    expect(await sandboxStatus(running)).toBe(401);
  } finally {
    await running.stop();
  }
});

const collisions = [
  ["startup operator", primary.hash, {}],
  ["central tunnel", tunnel.hash, { tunnelCentral: { expectedBearerHash: tunnel.hash } }],
] as const;

for (const [label, tokenHash, opts] of collisions) {
  test(`a ${label} hash missing from the file disables the whole block`, async () => {
    const path = join(dir, `collision-${label}.yaml`);
    saveAgentConfig(agentConfig(sandboxBlock([client, { ...otherClient, tokenHash }])), path);
    const sandbox = sandboxConfigReader(path);
    expect(sandbox().enabled).toBe(true);
    const running = fixtureAgent({
      ...opts,
      sandbox,
      tunnelJournalPath: join(dir, "overlap.jsonl"),
    });
    try {
      expect(await sandboxStatus(running)).toBe(401);
    } finally {
      await running.stop();
    }
  });
}

test("a startup managedPeerColdCredentials hash missing from the file disables the whole block", async () => {
  const path = join(dir, "peer-overlap.yaml");
  const collidingHash = hashToken(credentials.unknown);
  saveAgentConfig(
    agentConfig(sandboxBlock([client, { ...otherClient, tokenHash: collidingHash }])),
    path,
  );
  const sandbox = sandboxConfigReader(path);
  expect(sandbox().enabled).toBe(true);

  const runtime = join(dir, "peer-runtime");
  mkdirSync(runtime);
  writeFileSync(managedRuntimeMarker(runtime), "");
  const previousRuntime = process.env["LOCAL_AI_RUNTIME_DIR"];
  process.env["LOCAL_AI_RUNTIME_DIR"] = runtime;
  let running: RunningAgent | undefined;
  try {
    running = fixtureAgent({
      nodeName: "fixture",
      sandbox,
      declaredModels: true,
      residencyLeases: true,
      executionAdmission: [
        {
          name: "fixture",
          foregroundPorts: [19000],
          backgroundPorts: [19001],
          foregroundConcurrency: 1,
          maxQueued: 4,
          maxQueuedBytes: 4096,
          maxPerPrincipal: 4,
          maxQueueWaitMs: 2000,
          starvationBoundMs: 2000,
          maxContextTokens: 128,
          maxCompletionTokens: 8,
        },
      ],
      managedLaunchAdmission: {
        ownerNodeId: "fixture",
        ownsNode: (node) => node === "local",
        runOwnedLifecycle: (run) => run(),
        run: () => Promise.resolve({ ran: false, detail: "fixture" }),
      },
      managedColdOwnerFactory: () => ({
        pin: (): undefined => undefined,
        activate: (): Promise<"refused"> => Promise.resolve("refused"),
        ready: (): Promise<undefined> => Promise.resolve(undefined),
        stillOwns: (): boolean => false,
      }),
      managedPeerColdCredentials: [
        { name: "peer", tokenHash: peer.hash, models: ["fixture.gguf"] },
        { name: "conflicting-peer", tokenHash: collidingHash, models: ["fixture.gguf"] },
      ],
    });
    expect(await sandboxStatus(running)).toBe(401);
    const resolve = "/_llamactl/peer-cold/v1/resolve";
    expect((await fetchAgent(running, "peer", "POST", resolve, {})).status).toBe(400);
    expect((await fetchAgent(running, "unknown", "POST", resolve, {})).status).toBe(401);
  } finally {
    try {
      await running?.stop();
    } finally {
      if (previousRuntime === undefined)
        Reflect.deleteProperty(process.env, "LOCAL_AI_RUNTIME_DIR");
      else process.env["LOCAL_AI_RUNTIME_DIR"] = previousRuntime;
    }
  }
});

test("live named bearer overlap is checked without a change to the sandbox YAML", async () => {
  const path = join(dir, "live-overlap.yaml");
  saveAgentConfig(agentConfig(sandboxBlock()), path);
  let collides = false;
  const running = fixtureAgent({
    sandbox: sandboxConfigReader(path),
    bearerTokens: () => (collides ? [{ name: "live", tokenHash: otherClient.tokenHash }] : []),
  });
  try {
    expect(await sandboxStatus(running)).toBe(412);
    collides = true;
    expect(await sandboxStatus(running)).toBe(401);
    collides = false;
    expect(await sandboxStatus(running)).toBe(412);
  } finally {
    await running.stop();
  }
});

function pinnedWebSocket(ca: string): ClientWebSocketConstructor {
  const BunWebSocket = WebSocket as unknown as new (
    url: string,
    options: { tls: { ca: string } },
  ) => WebSocket;
  return class extends BunWebSocket {
    constructor(url: string) {
      super(url, { tls: { ca } });
    }
  } as unknown as ClientWebSocketConstructor;
}

test("the tunnel node refuses relayed operator requests and subscriptions for sandbox.acquire", async () => {
  const { promise: ready, resolve } = Promise.withResolvers<undefined>();
  const node = fixtureAgent({
    tunnelDial: {
      url: agent.url.replace("https:", "wss:") + "/tunnel",
      bearer: tunnel.token,
      nodeName: "fixture-node",
      WebSocketCtor: pinnedWebSocket(cert.certPem),
      onStateChange: (state) => {
        if (state === "ready") resolve(undefined);
      },
    },
  });
  const refusal = "sandbox procedure requires sandbox client credentials";
  const path = "/tunnel-relay/fixture-node";
  const method = "sandbox.acquire";
  try {
    await ready;
    const reply = await fetchAgent(agent, "primary", "POST", path, { method, type: "mutation" });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({
      type: "res",
      error: { code: "handler-threw", message: refusal },
    });

    const stream = await fetchAgent(agent, "primary", "POST", path + "?stream=true", {
      method,
      type: "subscription",
    });
    expect(stream.status).toBe(200);
    const done = { ok: false, error: { code: "subscription-error", message: refusal } };
    expect(await stream.text()).toBe(`event: done\ndata: ${JSON.stringify(done)}\n\n`);
  } finally {
    await node.stop();
  }
});

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

// Mirrors vendor/cell/packages/sdk/src/client-control.ts.
function errorReason(value: unknown): "transport" | "ContractMismatch" | "client_error" {
  const { message, code: numericCode, data } = record(value) ?? {};
  if (typeof message !== "string" || typeof numericCode !== "number") return "transport";
  const { code } = record(data) ?? {};
  if (code === "NOT_FOUND") return "ContractMismatch";
  if (code === "UNAUTHORIZED" || code === "FORBIDDEN" || code === "BAD_REQUEST") {
    return "client_error";
  }
  return "transport";
}

function refusalReason(value: unknown): ReturnType<typeof errorReason> {
  const envelope = record(value);
  if (envelope === undefined || !("error" in envelope) || "result" in envelope) return "transport";
  return errorReason(envelope["error"]);
}

async function expectSandboxRefusals(running: RunningAgent, credential: Credential): Promise<void> {
  const refusal = {
    error: {
      message: "Unauthorized",
      code: -32001,
      data: { code: "UNAUTHORIZED", httpStatus: 401 },
    },
  };

  const single = await fetchAgent(running, credential, "POST", "/trpc/sandbox.acquire", {});
  expect(single.status).toBe(401);
  const body: unknown = await single.json();
  expect(body).toEqual(refusal);
  expect(refusalReason(body)).toBe("client_error");

  const batch = await fetchAgent(
    running,
    credential,
    "POST",
    "/trpc/sandbox.acquire%2Csandbox.renew,sandbox.release?batch=1",
    { 0: {}, 1: {}, 2: {} },
  );
  expect(batch.status).toBe(401);
  const entries: unknown = await batch.json();
  expect(entries).toEqual([refusal, refusal, refusal]);
  expect(Array.isArray(entries) ? entries.map(refusalReason) : entries).toEqual([
    "client_error",
    "client_error",
    "client_error",
  ]);
}

// Kills: plain bearer refusal for unknown sandbox tokens.
test("unknown sandbox tokens return SDK client errors for single and batched calls", async () => {
  await expectSandboxRefusals(agent, "unknown");
});

// Kills: plain bearer refusal for revoked sandbox tokens.
test("revoked sandbox tokens return SDK client errors for single and batched calls", async () => {
  const path = join(dir, "refusal-revocation.yaml");
  saveAgentConfig(agentConfig(sandboxBlock()), path);
  const running = fixtureAgent({ sandbox: sandboxConfigReader(path) });
  try {
    expect(await sandboxStatus(running)).toBe(412);
    saveAgentConfig(agentConfig(sandboxBlock([otherClient])), path);
    await expectSandboxRefusals(running, "sandbox");
  } finally {
    await running.stop();
  }
});

// Kills: plain bearer refusal when a credential collision disables sandbox clients.
test("sandbox credential collisions return SDK client errors for single and batched calls", async () => {
  const path = join(dir, "refusal-collision.yaml");
  saveAgentConfig(
    agentConfig(sandboxBlock([client, { ...otherClient, tokenHash: primary.hash }])),
    path,
  );
  const sandbox = sandboxConfigReader(path);
  expect(sandbox().enabled).toBe(true);
  const running = fixtureAgent({ sandbox });
  try {
    await expectSandboxRefusals(running, "sandbox");
  } finally {
    await running.stop();
  }
});

for (const [label, opts] of disabledCases) {
  // Kills: plain bearer refusal when the sandbox reader is absent, disabled, or throws.
  test(`${label} sandbox reader returns SDK client errors for single and batched calls`, async () => {
    const running = fixtureAgent(opts);
    try {
      await expectSandboxRefusals(running, "sandbox");
    } finally {
      await running.stop();
    }
  });
}

// Kills: tRPC envelope applied to a mixed sandbox and non-sandbox batch.
test("sandbox tokens on mixed paths still receive the plain bearer refusal", async () => {
  const response = await fetchAgent(agent, "sandbox", "GET", "/trpc/sandbox.list,env?batch=1");
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({
    error: { code: "UNAUTHORIZED", message: "invalid bearer token" },
  });
});

// Kills: drop-claims.
test("the sandbox HTTP handler passes verified claims to the tRPC procedure", async () => {
  const t = initTRPC.context<SandboxRequestContext>().create();
  const router = t.router({
    sandbox: t.router({
      acquire: t.procedure.mutation(({ ctx: { sandboxClaims } }) =>
        requireSandboxClaims(sandboxClaims === undefined ? {} : { sandboxClaims }),
      ),
    }),
  });
  const url = new URL("https://127.0.0.1/trpc/sandbox.acquire");
  const request = new Request(url.href, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const path = join(dir, "claims.yaml");
  saveAgentConfig(agentConfig(sandboxBlock()), path);
  const opts = { tokenHash: primary.hash, sandbox: sandboxConfigReader(path) };
  const response = await handleSandboxRequest(
    request,
    url,
    "/trpc",
    credentials.sandbox,
    opts,
    { address: "127.0.0.1" },
    router,
  );

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    result: {
      data: {
        clientId: client.id,
        priorityCap: client.priorityCap,
        maintenance: client.maintenance,
      },
    },
  });
});
