// #284 (DF-11): managed owner routing for the residency releaseSession MCP
// tool. The fixture is hermetic: all llamactl state lives under a temporary
// directory and the only network peer is the in-process owner agent.
import type { SessionRefcounts } from "@llamactl/core/residency/sessions";

import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import {
  createSessionRefcounts,
  setSessionRefcountRegistry,
} from "@llamactl/core/residency/sessions";
import { auth, config, configSchema, startManagedAgentServer, tls } from "@llamactl/remote";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.releaseSession";
const NODE = "managed-owner";
const ALIAS = "local-alias";
const WORKLOAD = "owner-w1";
const OPERATOR = "fixture-owner-operator";
const TEST_TIMEOUT_MS = 30_000;

function configure(dir: string): () => void {
  const values = {
    DEV_STORAGE: dir,
    LOCAL_AI_RUNTIME_DIR: join(dir, "runtime"),
    LLAMACTL_WORKLOADS_DIR: join(dir, "workloads"),
    LLAMACTL_RESIDENCY_STORE: join(dir, "operations.sqlite"),
    LLAMACTL_CONFIG: join(dir, "config.yaml"),
    LLAMACTL_MCP_AUDIT_DIR: join(dir, "audit"),
    LLAMACTL_NODE_NAME: "",
  };
  const previous = Object.keys(values).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  mkdirSync(values.LLAMACTL_MCP_AUDIT_DIR, { recursive: true });
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  };
}

function resultOf(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const first: unknown = Array.isArray(result.content) ? result.content[0] : null;
  if (
    first === null ||
    typeof first !== "object" ||
    !("text" in first) ||
    typeof first.text !== "string"
  ) {
    throw new Error("MCP tool did not return a text result");
  }
  return JSON.parse(first.text) as unknown;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first: unknown = Array.isArray(result.content) ? result.content[0] : null;
  if (
    first === null ||
    typeof first !== "object" ||
    !("text" in first) ||
    typeof first.text !== "string"
  ) {
    return "";
  }
  return first.text;
}

type OwnerFixture = {
  client: Client;
  seen: string[];
  reg: SessionRefcounts;
  auditDir: string;
};

async function withOwnerFixture(run: (fixture: OwnerFixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-managed-release-session-"));
  const restore = configure(dir);
  const seen: string[] = [];
  const server = buildMcpServer();
  const client = new Client({ name: "managed-release-session-fixture", version: "1" });
  let owner: Awaited<ReturnType<typeof startManagedAgentServer>> | undefined;
  try {
    const cert = await tls.generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
    owner = await startManagedAgentServer(
      {
        tls: { certPath: cert.certPath, keyPath: cert.keyPath },
        tokenHash: auth.hashToken(OPERATOR),
        advertiseMdns: false,
        onRequest: (url) => {
          seen.push(url.pathname);
        },
      },
      NODE,
      {
        nowMs: () => 100,
        onCapacityAudit: () => undefined,
        readCapacity: () => ({
          source: "linux-procfs",
          observedAtMs: 100,
          physicalBytes: 64 * 1024 ** 3,
          availableBytes: 48 * 1024 ** 3,
          scope: { kind: "host-physical" },
          pressure: "normal",
          swapUsedBytes: 0,
        }),
      },
    );
    const cfg = configSchema.freshConfig();
    const cluster = cfg.clusters.at(0);
    const user = cfg.users.at(0);
    if (cluster === undefined || user === undefined)
      throw new Error("fixture kubeconfig incomplete");
    user.token = OPERATOR;
    cluster.nodes.push(
      {
        name: NODE,
        endpoint: owner.url,
        certificate: cert.certPem,
        certificateFingerprint: cert.fingerprint,
        tunnelPreferred: false,
      },
      { name: ALIAS, endpoint: configSchema.LOCAL_NODE_ENDPOINT },
    );
    config.saveConfig(cfg);

    const nowMs = 1_000;
    const reg = createSessionRefcounts({ idleTimeoutMs: 60_000, now: () => nowMs });
    setSessionRefcountRegistry(reg);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run({ client, seen, reg, auditDir: join(dir, "audit") });
  } finally {
    await client.close();
    await server.close();
    await owner?.stop();
    setSessionRefcountRegistry(null);
    setResidencyLeaseRegistry(null);
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
}

function bindIdle(reg: SessionRefcounts): void {
  reg.acquire("s-1", WORKLOAD);
  reg.release("s-1");
}

function auditLines(auditDir: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const file of readdirSync(auditDir).filter((name) => name.startsWith("llamactl-"))) {
    const body = readFileSync(join(auditDir, file), "utf8");
    for (const line of body.trim().split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

test(
  "MR1: releaseSession advertises managed owner routing",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const tool = (await client.listTools()).tools.find((candidate) => candidate.name === TOOL);
      const schema = (tool?.inputSchema ?? {}) as {
        properties?: Record<string, unknown>;
        required?: string[];
      };

      expect(schema.properties).toHaveProperty("managed");
      expect(schema.properties).toHaveProperty("node");
      expect(schema.required).toEqual(["sessionId"]);
      expect(tool?.description ?? "").toContain("ManagedOwnerUnavailable");
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MR2: managed dry-run previews on the owner without releasing the binding",
  async () => {
    await withOwnerFixture(async ({ client, seen, reg, auditDir }) => {
      bindIdle(reg);
      seen.length = 0;

      const result = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-1", dryRun: true, managed: true, node: NODE },
      });

      expect(result.isError).not.toBe(true);
      expect(resultOf(result)).toMatchObject({
        ok: true,
        dryRun: true,
        sessionId: "s-1",
        workload: WORKLOAD,
      });
      const previewHits = seen.filter((p) =>
        p.startsWith("/trpc/residencyReleaseSessionPreview"),
      ).length;
      const wetHits = seen.filter(
        (p) =>
          p.startsWith("/trpc/residencyReleaseSession") &&
          !p.startsWith("/trpc/residencyReleaseSessionPreview"),
      ).length;
      expect(previewHits).toBeGreaterThanOrEqual(1);
      expect(wetHits).toBe(0);
      expect(reg.activeSessions(WORKLOAD)).toEqual(["s-1"]);

      const rows = auditLines(auditDir).filter((row) => row["tool"] === TOOL);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.["dryRun"]).toBe(true);
      expect(rows[0]?.["input"]).toMatchObject({ dryRun: true, managed: true, node: NODE });
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MR3: managed confirm releases on the owner and audits managed input",
  async () => {
    await withOwnerFixture(async ({ client, seen, reg, auditDir }) => {
      bindIdle(reg);
      seen.length = 0;

      const result = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-1", confirm: true, managed: true, node: NODE },
      });

      expect(result.isError).not.toBe(true);
      expect(resultOf(result)).toMatchObject({ ok: true, sessionId: "s-1" });
      const previewHits = seen.filter((p) =>
        p.startsWith("/trpc/residencyReleaseSessionPreview"),
      ).length;
      const wetHits = seen.filter(
        (p) =>
          p.startsWith("/trpc/residencyReleaseSession") &&
          !p.startsWith("/trpc/residencyReleaseSessionPreview"),
      ).length;
      expect(wetHits).toBeGreaterThanOrEqual(1);
      expect(previewHits).toBe(0);
      expect(reg.activeSessions(WORKLOAD)).toEqual([]);

      const rows = auditLines(auditDir).filter((row) => row["tool"] === TOOL);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.["dryRun"]).toBe(false);
      expect(rows[0]?.["input"]).toMatchObject({ managed: true, node: NODE });
    });
  },
  TEST_TIMEOUT_MS,
);

// Regression guard: passes at the pinned base because zod strips managed/node
// and the base !confirm refusal fires before any release path.
test(
  "MR4: managed release still refuses without confirm before owner contact",
  async () => {
    await withOwnerFixture(async ({ client, seen, reg, auditDir }) => {
      bindIdle(reg);
      seen.length = 0;

      const result = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-1", managed: true, node: NODE },
      });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("refusing without confirm: true");
      const previewHits = seen.filter((p) =>
        p.startsWith("/trpc/residencyReleaseSessionPreview"),
      ).length;
      const wetHits = seen.filter(
        (p) =>
          p.startsWith("/trpc/residencyReleaseSession") &&
          !p.startsWith("/trpc/residencyReleaseSessionPreview"),
      ).length;
      expect(previewHits + wetHits).toBe(0);
      expect(auditLines(auditDir).filter((row) => row["tool"] === TOOL)).toHaveLength(0);
      expect(reg.activeSessions(WORKLOAD)).toEqual(["s-1"]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MR5: managed dry-run refuses a non-agent node before previewing",
  async () => {
    await withOwnerFixture(async ({ client, seen, reg }) => {
      bindIdle(reg);
      seen.length = 0;

      const result = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-1", dryRun: true, managed: true, node: ALIAS },
      });

      expect(result.isError).toBe(true);
      expect(resultOf(result)).toEqual({
        reason: "ManagedOwnerUnavailable",
        node: ALIAS,
        detail: "name an authenticated managed agent",
      });
      const previewHits = seen.filter((p) =>
        p.startsWith("/trpc/residencyReleaseSessionPreview"),
      ).length;
      const wetHits = seen.filter(
        (p) =>
          p.startsWith("/trpc/residencyReleaseSession") &&
          !p.startsWith("/trpc/residencyReleaseSessionPreview"),
      ).length;
      expect(previewHits + wetHits).toBe(0);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MR6: managed release requires node before releasing anything",
  async () => {
    await withOwnerFixture(async ({ client, reg }) => {
      bindIdle(reg);

      const result = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-1", confirm: true, managed: true },
      });

      expect(result.isError).toBe(true);
      expect(resultOf(result)).toEqual({
        reason: "ManagedOwnerUnavailable",
        detail: "managed: true requires node",
      });
      expect(reg.activeSessions(WORKLOAD)).toEqual(["s-1"]);
    });
  },
  TEST_TIMEOUT_MS,
);

// Regression guard: passes at the pinned base; without managed, node is ignored
// and the release stays in the MCP server's own process.
test(
  "MR7: unmanaged release ignores node and stays process-local",
  async () => {
    await withOwnerFixture(async ({ client, seen, reg }) => {
      bindIdle(reg);
      seen.length = 0;

      const result = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-1", confirm: true, node: NODE },
      });

      expect(result.isError).not.toBe(true);
      expect(resultOf(result)).toMatchObject({ ok: true, sessionId: "s-1" });
      const previewHits = seen.filter((p) =>
        p.startsWith("/trpc/residencyReleaseSessionPreview"),
      ).length;
      const wetHits = seen.filter(
        (p) =>
          p.startsWith("/trpc/residencyReleaseSession") &&
          !p.startsWith("/trpc/residencyReleaseSessionPreview"),
      ).length;
      expect(previewHits + wetHits).toBe(0);
      expect(reg.activeSessions(WORKLOAD)).toEqual([]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MR8: managed confirm passes the owner's refusals through as isError",
  async () => {
    await withOwnerFixture(async ({ client, reg }) => {
      const missing = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-missing", confirm: true, managed: true, node: NODE },
      });

      expect(missing.isError).toBe(true);
      expect(resultOf(missing)).toMatchObject({
        ok: false,
        reason: "SessionNotFound",
        sessionId: "s-missing",
      });

      reg.acquire("s-1", WORKLOAD);
      const inFlight = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-1", confirm: true, managed: true, node: NODE },
      });

      expect(inFlight.isError).toBe(true);
      expect(resultOf(inFlight)).toMatchObject({
        ok: false,
        reason: "SessionInFlight",
        sessionId: "s-1",
      });
      expect(reg.activeSessions(WORKLOAD)).toEqual(["s-1"]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MR9: managed dry-run passes the owner's refusals through as isError",
  async () => {
    await withOwnerFixture(async ({ client, reg }) => {
      const missing = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-missing", dryRun: true, managed: true, node: NODE },
      });

      expect(missing.isError).toBe(true);
      expect(resultOf(missing)).toMatchObject({
        ok: false,
        dryRun: true,
        reason: "SessionNotFound",
        sessionId: "s-missing",
      });

      reg.acquire("s-1", WORKLOAD);
      const inFlight = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-1", dryRun: true, managed: true, node: NODE },
      });

      expect(inFlight.isError).toBe(true);
      expect(resultOf(inFlight)).toMatchObject({
        ok: false,
        dryRun: true,
        reason: "SessionInFlight",
        sessionId: "s-1",
      });
      expect(reg.activeSessions(WORKLOAD)).toEqual(["s-1"]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MR10: managed confirm forwards force so the owner releases an in-flight binding",
  async () => {
    await withOwnerFixture(async ({ client, reg }) => {
      reg.acquire("s-1", WORKLOAD);

      const result = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-1", confirm: true, force: true, managed: true, node: NODE },
      });

      expect(result.isError).not.toBe(true);
      expect(resultOf(result)).toMatchObject({ ok: true, sessionId: "s-1" });
      expect(reg.activeSessions(WORKLOAD)).toEqual([]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MR11: managed dry-run forwards force so the owner previews an in-flight binding",
  async () => {
    await withOwnerFixture(async ({ client, reg }) => {
      reg.acquire("s-1", WORKLOAD);

      const result = await client.callTool({
        name: TOOL,
        arguments: { sessionId: "s-1", dryRun: true, force: true, managed: true, node: NODE },
      });

      expect(result.isError).not.toBe(true);
      expect(resultOf(result)).toMatchObject({ ok: true, dryRun: true, sessionId: "s-1" });
      expect(reg.activeSessions(WORKLOAD)).toEqual(["s-1"]);
    });
  },
  TEST_TIMEOUT_MS,
);
