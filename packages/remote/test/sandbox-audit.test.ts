import type { AgentConfig } from "@llamactl/core/config/agent-config";

import { sandboxConfigReader, saveAgentConfig } from "@llamactl/core/config/agent-config";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { generateToken, hashToken } from "../src/server/auth.js";
import { registry } from "../src/server/metrics.js";
import {
  type RunningAgent,
  type SandboxAuditRecord,
  type SandboxRefusalReason,
  type StartAgentOptions,
  startAgentServer,
} from "../src/server/serve.js";

const operator = generateToken();
const sandboxToken = "ll_sbx_" + randomBytes(24).toString("base64url");
const unknownToken = "ll_sbx_" + randomBytes(24).toString("base64url");
const clientId = "audit-ci";
const loopback = { address: "127.0.0.1", port: 40001, family: "IPv4" };
const remotePeer = { address: "192.0.2.20", port: 40002, family: "IPv4" };
const REQUESTS = "llamactl_sandbox_client_requests_total";
const secrets = [sandboxToken, hashToken(sandboxToken), unknownToken, hashToken(unknownToken)];

const state = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMACTL_CONFIG",
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_RESIDENCY_STORE",
] as const;
const previous = new Map<string, string | undefined>();

let dir: string;
let sandbox: NonNullable<StartAgentOptions["sandbox"]>;
let collided: NonNullable<StartAgentOptions["sandbox"]>;

function sandboxBlock(
  clients: { id: string; tokenHash: string }[],
): NonNullable<AgentConfig["sandbox"]> {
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

function readerFor(name: string, block: NonNullable<AgentConfig["sandbox"]>): typeof sandbox {
  const path = join(dir, name);
  saveAgentConfig(
    {
      apiVersion: "llamactl/v1",
      kind: "AgentConfig",
      nodeName: "fixture",
      bindHost: "127.0.0.1",
      port: 7843,
      certPath: join(dir, "cert.pem"),
      keyPath: join(dir, "key.pem"),
      fingerprint: `sha256:${"a".repeat(64)}`,
      tokenHash: hashToken("different-operator-in-file"),
      sandbox: block,
    },
    path,
  );
  return sandboxConfigReader(path);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-sandbox-audit-"));
  for (const key of state) {
    previous.set(key, process.env[key]);
    process.env[key] = join(dir, key.toLowerCase());
  }
  sandbox = readerFor(
    "agent.yaml",
    sandboxBlock([{ id: clientId, tokenHash: hashToken(sandboxToken) }]),
  );
  // The startup operator hash in the client list suspends the whole client set.
  collided = readerFor(
    "collided.yaml",
    sandboxBlock([
      { id: clientId, tokenHash: hashToken(sandboxToken) },
      { id: "collides", tokenHash: operator.hash },
    ]),
  );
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
    sandbox,
    sandboxServiceFactory: () => Promise.reject(new Error("fixture has no sandbox service")),
    ...overrides,
  });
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
  token: string,
  peer: { address: string; port?: number; family?: string } = loopback,
): Promise<Response> {
  const request = new Request(`http://agent.test${path}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (agent.handleRequest === undefined) throw new Error("agent has no synthetic request path");
  return agent.handleRequest(request, peer);
}

function sampleValue(text: string, name: string, labels: Record<string, string>): number {
  const wanted = JSON.stringify(Object.entries(labels).sort());
  for (const line of text.split("\n")) {
    const match = /^([a-z_]+)\{([^}]*)\} (\S+)$/.exec(line);
    if (match?.[1] !== name) continue;
    const found = [...(match[2] ?? "").matchAll(/(\w+)="([^"]*)"/g)]
      .map(([, key, value]) => [key ?? "", value ?? ""])
      .filter(([key]) => key !== "service");
    if (JSON.stringify(found.sort()) === wanted) return Number(match[3]);
  }
  return 0;
}

async function counter(labels: Record<string, string>): Promise<number> {
  return sampleValue(await registry.metrics(), REQUESTS, labels);
}

async function captureStderr(fn: () => Promise<void>): Promise<string> {
  const original = process.stderr.write.bind(process.stderr);
  let buf = "";
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
  return buf;
}

test("an authenticated sandbox request is audited under its client id and counted", async () => {
  const records: SandboxAuditRecord[] = [];
  const labels = { client: clientId, outcome: "authenticated" };
  const before = await counter(labels);
  await withAgent(
    { onSandboxAudit: (record: SandboxAuditRecord) => records.push(record) },
    async (agent) => {
      const response = await call(agent, "/trpc/sandbox.offer,sandbox.list?batch=1", sandboxToken);
      expect([401, 403]).not.toContain(response.status);
    },
  );
  expect(records).toEqual([
    {
      clientId,
      method: "GET",
      procedure: "sandbox.offer,sandbox.list",
      outcome: "authenticated",
      remote: "127.0.0.1:40001",
    },
  ]);
  expect((await counter(labels)) - before).toBe(1);
  for (const secret of secrets) expect(JSON.stringify(records)).not.toContain(secret);
});

test("the agent's metrics endpoint serves the sandbox client counters", async () => {
  await withAgent({ onSandboxAudit: () => undefined }, async (agent) => {
    expect((await call(agent, "/trpc/sandbox.offer", sandboxToken)).status).toBe(412);
    const scrape = await call(agent, "/metrics", operator.token);
    expect(scrape.status).toBe(200);
    const text = await scrape.text();
    expect(
      sampleValue(text, REQUESTS, { client: clientId, outcome: "authenticated" }),
    ).toBeGreaterThan(0);
    for (const secret of secrets) expect(text).not.toContain(secret);
  });
});

const refusals: readonly {
  name: string;
  path: string;
  token: string;
  peer: typeof loopback;
  reason: SandboxRefusalReason;
  audited: string | null;
}[] = [
  {
    name: "a known client on a non-sandbox path",
    path: "/trpc/env",
    token: sandboxToken,
    peer: loopback,
    reason: "non_sandbox_path",
    audited: "/trpc/env",
  },
  {
    name: "a known client from an off-host peer on plain HTTP",
    path: "/trpc/sandbox.acquire",
    token: sandboxToken,
    peer: remotePeer,
    reason: "insecure_transport",
    audited: "sandbox.acquire",
  },
  {
    name: "an unknown credential",
    path: "/trpc/sandbox.offer",
    token: unknownToken,
    peer: loopback,
    reason: "unknown_client",
    audited: null,
  },
  {
    name: "an unknown credential from an off-host peer on plain HTTP",
    path: "/trpc/sandbox.offer",
    token: unknownToken,
    peer: remotePeer,
    reason: "insecure_transport",
    audited: null,
  },
];

for (const refusal of refusals) {
  test(`${refusal.name} is refused, counted by reason and audited only when the client is known`, async () => {
    const records: SandboxAuditRecord[] = [];
    const labels: Record<string, string> =
      refusal.audited === null
        ? { outcome: "refused", reason: refusal.reason }
        : { client: clientId, outcome: "refused", reason: refusal.reason };
    const before = await counter(labels);
    await withAgent(
      { onSandboxAudit: (record: SandboxAuditRecord) => records.push(record) },
      async (agent) => {
        const response = await call(agent, refusal.path, refusal.token, refusal.peer);
        expect([401, 403]).toContain(response.status);
      },
    );
    expect((await counter(labels)) - before).toBe(1);
    expect(records).toEqual(
      refusal.audited === null
        ? []
        : [
            {
              clientId,
              method: "GET",
              procedure: refusal.audited,
              outcome: "refused",
              reason: refusal.reason,
              remote: `${refusal.peer.address}:${String(refusal.peer.port)}`,
            },
          ],
    );
  });
}

const unavailable: readonly [string, Partial<StartAgentOptions>, SandboxRefusalReason][] = [
  ["a disabled sandbox block", { sandbox: () => ({ enabled: false }) }, "sandbox_disabled"],
  [
    "a throwing sandbox reader",
    {
      sandbox: (): never => {
        throw new Error("fixture read failure");
      },
    },
    "sandbox_disabled",
  ],
  [
    "a client set suspended by a credential collision",
    { sandbox: () => collided() },
    "clients_unavailable",
  ],
];

for (const [name, overrides, reason] of unavailable) {
  test(`${name} refuses sandbox credentials with reason ${reason}`, async () => {
    const records: SandboxAuditRecord[] = [];
    const labels = { outcome: "refused", reason };
    const before = await counter(labels);
    await withAgent(
      { ...overrides, onSandboxAudit: (record: SandboxAuditRecord) => records.push(record) },
      async (agent) => {
        expect((await call(agent, "/trpc/sandbox.offer", sandboxToken)).status).toBe(401);
      },
    );
    expect((await counter(labels)) - before).toBe(1);
    expect(records).toEqual([]);
  });
}

test("without a hook the agent writes one stderr line per audited request", async () => {
  let captured = "";
  await withAgent({}, async (agent) => {
    captured = await captureStderr(async () => {
      expect((await call(agent, "/trpc/sandbox.offer", sandboxToken)).status).toBe(412);
      expect((await call(agent, "/trpc/env?secret=zzz", sandboxToken)).status).toBe(401);
      expect((await call(agent, "/trpc/sandbox.offer", unknownToken)).status).toBe(401);
    });
  });
  const lines = captured.split("\n").filter((line) => line.startsWith("[agent] sandbox"));
  expect(lines).toEqual([
    `[agent] sandbox auth client=${clientId} GET sandbox.offer from 127.0.0.1:40001`,
    `[agent] sandbox refused client=${clientId} reason=non_sandbox_path GET /trpc/env from 127.0.0.1:40001`,
  ]);
  expect(captured).not.toContain("zzz");
  for (const secret of secrets) expect(captured).not.toContain(secret);
});

test("a throwing audit hook still serves the request and notes the failure without the credential", async () => {
  let captured = "";
  let status = 0;
  await withAgent(
    {
      onSandboxAudit: (): void => {
        throw new Error("audit sink down");
      },
    },
    async (agent) => {
      captured = await captureStderr(async () => {
        status = (await call(agent, "/trpc/sandbox.offer", sandboxToken)).status;
      });
    },
  );
  expect(status).toBe(412);
  expect(captured).toContain(
    `[agent] sandbox audit sink failed for client=${clientId} GET sandbox.offer`,
  );
  for (const secret of secrets) expect(captured).not.toContain(secret);
});
