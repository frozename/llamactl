import type { AgentConfig } from "@llamactl/core/config/agent-config";

import { sandboxConfigReader, saveAgentConfig } from "@llamactl/core/config/agent-config";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { generateToken, hashToken } from "../src/server/auth.js";
import {
  type RunningAgent,
  type StartAgentOptions,
  startAgentServer,
} from "../src/server/serve.js";
import { generateSelfSignedCert } from "../src/server/tls.js";

const operator = generateToken();
const sandboxToken = "ll_sbx_" + randomBytes(24).toString("base64url");
const unknownToken = "ll_sbx_" + randomBytes(24).toString("base64url");
const remotePeer = { address: "192.0.2.10", port: 40000, family: "IPv4" };
const refusal = "sandbox credentials require TLS or a loopback client";
const forbidden = {
  error: { message: refusal, code: -32003, data: { code: "FORBIDDEN", httpStatus: 403 } },
};

const state = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMACTL_CONFIG",
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_RESIDENCY_STORE",
] as const;
const previous = new Map<string, string | undefined>();

let dir: string;
let cert: Awaited<ReturnType<typeof generateSelfSignedCert>>;
let sandbox: NonNullable<StartAgentOptions["sandbox"]>;

function fixtureConfig(): AgentConfig {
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
    sandbox: {
      enabled: true,
      cellRoot: join(dir, "cell"),
      imageAllowlist: [`registry.example/sandbox@sha256:${"a".repeat(64)}`],
      leaseDatabasePath: join(dir, "state", "leases.sqlite"),
      execTokenKeyFile: join(dir, "keys", "exec"),
      pool: { name: "inference", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
      admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
      clients: [{ id: "transport-ci", tokenHash: hashToken(sandboxToken) }],
      dataPlane: [
        {
          flavour: "linux-container",
          host: "worker.example",
          port: 22,
          user: "cell",
          hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
        },
      ],
    },
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-sandbox-transport-"));
  for (const key of state) {
    previous.set(key, process.env[key]);
    process.env[key] = join(dir, key.toLowerCase());
  }
  cert = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
  const path = join(dir, "agent.yaml");
  saveAgentConfig(fixtureConfig(), path);
  sandbox = sandboxConfigReader(path);
});

afterAll(() => {
  for (const [key, value] of previous) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

// No sandbox service is published, so an admitted sandbox call answers 412.
function start(overrides: Partial<StartAgentOptions> = {}): RunningAgent {
  return startAgentServer({
    tokenHash: operator.hash,
    advertiseMdns: false,
    onAuthenticated: () => undefined,
    onSandboxAudit: () => undefined,
    sandbox,
    sandboxServiceFactory: () => Promise.reject(new Error("fixture has no sandbox service")),
    ...overrides,
  } as StartAgentOptions);
}

async function withAgent(
  overrides: Partial<StartAgentOptions>,
  run: (agent: RunningAgent) => Promise<void>,
): Promise<void> {
  const agent = start(overrides);
  try {
    await run(agent);
  } finally {
    await agent.stop();
  }
}

function call(
  agent: RunningAgent,
  path: string,
  peer: { address: string; port?: number; family?: string } | null,
  token = sandboxToken,
): Promise<Response> {
  const request = new Request(`http://agent.test${path}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (agent.handleRequest === undefined) throw new Error("agent has no synthetic request path");
  return agent.handleRequest(request, peer);
}

test("a plain-HTTP listener refuses sandbox credentials from a non-loopback peer", async () => {
  await withAgent({}, async (agent) => {
    const single = await call(agent, "/trpc/sandbox.offer", remotePeer);
    expect(single.status).toBe(403);
    expect(await single.json()).toEqual(forbidden);

    const batch = await call(agent, "/trpc/sandbox.offer,sandbox.list?batch=1", remotePeer);
    expect(batch.status).toBe(403);
    expect(await batch.json()).toEqual([forbidden, forbidden]);
  });
});

test("the plain-HTTP refusal is the same whether or not the credential is known", async () => {
  await withAgent({}, async (agent) => {
    const response = await call(agent, "/trpc/sandbox.offer", remotePeer, unknownToken);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(forbidden);
  });
});

test("a sandbox credential on a non-sandbox path gets the plain-HTTP refusal too", async () => {
  await withAgent({}, async (agent) => {
    for (const path of ["/trpc/env", "/metrics"]) {
      const response = await call(agent, path, remotePeer);
      expect([path, response.status]).toEqual([path, 403]);
      expect(await response.json()).toEqual({ error: { code: "FORBIDDEN", message: refusal } });
    }
  });
});

test("a peer with no reported address counts as non-loopback", async () => {
  await withAgent({}, async (agent) => {
    const response = await call(agent, "/trpc/sandbox.offer", null);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(forbidden);
  });
});

test("loopback peers keep using sandbox credentials over plain HTTP", async () => {
  await withAgent({}, async (agent) => {
    for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const response = await call(agent, "/trpc/sandbox.offer", { address, port: 40000 });
      expect([address, response.status]).toEqual([address, 412]);
    }
    const socket = await fetch(`${agent.url}/trpc/sandbox.offer`, {
      headers: { authorization: `Bearer ${sandboxToken}` },
    });
    expect(socket.status).toBe(412);
  });
});

test("a TLS listener accepts sandbox credentials from non-loopback peers", async () => {
  await withAgent({ tls: { certPath: cert.certPath, keyPath: cert.keyPath } }, async (agent) => {
    expect(agent.url.startsWith("https://")).toBe(true);
    const response = await call(agent, "/trpc/sandbox.offer", remotePeer);
    expect(response.status).toBe(412);
  });
});

test("operator credentials on a plain-HTTP listener are not affected", async () => {
  await withAgent({}, async (agent) => {
    const response = await call(agent, "/trpc/env", remotePeer, operator.token);
    expect(response.status).toBe(200);
  });
});
