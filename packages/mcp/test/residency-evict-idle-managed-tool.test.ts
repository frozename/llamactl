// #284 (DF-11): managed owner routing for the read-only residency evictIdle
// MCP preview. The fixture is hermetic: all llamactl state lives under a
// temporary directory and the only network peer is the in-process owner agent.
import {
  auth,
  config,
  configSchema,
  createNodeClient,
  noderunStore,
  startManagedAgentServer,
  tls,
  workloadStore,
} from "@llamactl/remote";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test } from "bun:test";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.evictIdle";
const NODE = "managed-evict-owner";
const ALIAS = "managed-evict-alias";
const HANGING = "managed-evict-hanging-owner";
const WORKLOAD = "managed-reads-model";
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
  noderunStore.saveNodeRun(
    noderunStore.parseNodeRun(`
apiVersion: llamactl/v1
kind: NodeRun
metadata: { name: ${NODE} }
spec: { node: ${NODE}, budget: { memoryGiB: 24 } }
`),
    values.LLAMACTL_WORKLOADS_DIR,
  );
  workloadStore.saveWorkload(
    workloadStore.parseWorkload(`
apiVersion: llamactl/v1
kind: ModelRun
metadata:
  name: ${WORKLOAD}
  labels: { "llamactl.io/residency-profiles": code }
  annotations: { "llamactl.io/residency-profiles": code }
spec:
  node: ${NODE}
  enabled: true
  target: { kind: rel, value: managed-reads-fixture.gguf }
  resources: { expectedMemoryGiB: 2 }
status:
  phase: Stopped
  lastTransitionTime: "2026-01-01T00:00:00.000Z"
`),
    values.LLAMACTL_WORKLOADS_DIR,
  );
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

type HangingOwner = {
  /** Resolves when the hanging owner has received a residencyEvictIdle request. */
  received: Promise<void>;
  /** Resolves when that request's connection is closed by the caller. */
  closed: Promise<void>;
};

type OwnerFixture = {
  client: Client;
  seen: string[];
  cfg: ReturnType<typeof configSchema.freshConfig>;
  hanging: HangingOwner;
};

// A pinned HTTPS owner that accepts residencyEvictIdle and never answers, so
// the only way the request ends is the caller aborting it.
async function startHangingOwner(
  certPem: string,
  keyPem: string,
): Promise<{ server: HttpsServer; url: string; hanging: HangingOwner }> {
  let onReceived: () => void = () => undefined;
  let onClosed: () => void = () => undefined;
  const received = new Promise<void>((resolve) => {
    onReceived = resolve;
  });
  const closed = new Promise<void>((resolve) => {
    onClosed = resolve;
  });
  const server = createHttpsServer({ cert: certPem, key: keyPem }, (request, response) => {
    if (!(request.url ?? "").startsWith("/trpc/residencyEvictIdle")) {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.on("close", onClosed);
    onReceived();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no hanging owner port");
  return {
    server,
    url: `https://127.0.0.1:${String(address.port)}`,
    hanging: { received, closed },
  };
}

async function withOwnerFixture(run: (fixture: OwnerFixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-managed-evict-idle-"));
  const restore = configure(dir);
  const seen: string[] = [];
  const server = buildMcpServer();
  const client = new Client({ name: "managed-evict-idle-fixture", version: "1" });
  let owner: Awaited<ReturnType<typeof startManagedAgentServer>> | undefined;
  let hangingServer: HttpsServer | undefined;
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
    const hangingOwner = await startHangingOwner(cert.certPem, cert.keyPem);
    hangingServer = hangingOwner.server;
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
      {
        name: HANGING,
        endpoint: hangingOwner.url,
        certificate: cert.certPem,
        certificateFingerprint: cert.fingerprint,
        tunnelPreferred: false,
      },
    );
    config.saveConfig(cfg);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run({ client, seen, cfg, hanging: hangingOwner.hanging });
  } finally {
    await client.close();
    await server.close();
    await owner?.stop();
    if (hangingServer !== undefined) {
      const closing = hangingServer;
      closing.closeAllConnections();
      await new Promise<void>((resolve) => {
        closing.close(() => {
          resolve();
        });
      });
    }
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
}

function residencyProcedureCount(seen: readonly string[], procedure: string): number {
  const prefix = `/trpc/${procedure}`;
  return seen.filter((pathname) => pathname.startsWith(prefix)).length;
}

function sawResidencyProcedure(seen: readonly string[], procedure: string): boolean {
  return residencyProcedureCount(seen, procedure) > 0;
}

test(
  "ME1 listing: advertised read-only with the node and optional managed inputs",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const tool = (await client.listTools()).tools.find((candidate) => candidate.name === TOOL);
      expect(tool).toBeDefined();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      const schema = (tool?.inputSchema ?? {}) as { properties?: Record<string, unknown> };
      expect(Object.keys(schema.properties ?? {})).toEqual(["node", "managed"]);
      const description = tool?.description ?? "";
      for (const pin of [
        "managed: true",
        "ManagedOwnerUnavailable",
        "never sends targets",
        "MCP server's own process",
      ]) {
        expect(description).toContain(pin);
      }
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "ME2 managed read: reaches the owner and returns the owner's dry run",
  async () => {
    await withOwnerFixture(async ({ client, seen, cfg }) => {
      const direct = await createNodeClient(cfg, { nodeName: NODE }).residencyEvictIdle.mutate({
        node: NODE,
      });
      expect(direct.ok).toBe(false);
      if (direct.ok) throw new Error("fixture owner unexpectedly enabled idle eviction");
      expect(direct.reason).toBe("Disabled");

      seen.length = 0;
      const managedResult = await client.callTool({
        name: TOOL,
        arguments: { node: NODE, managed: true },
      });
      expect(managedResult.isError).not.toBe(true);
      expect(resultOf(managedResult)).toEqual(direct);
      expect(residencyProcedureCount(seen, "residencyEvictIdle")).toBe(1);

      seen.length = 0;
      const localResult = await client.callTool({
        name: TOOL,
        arguments: { node: NODE },
      });
      expect(localResult.isError).not.toBe(true);
      expect(residencyProcedureCount(seen, "residencyEvictIdle")).toBe(0);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "ME3 extra wet arguments: the managed preview never forwards targets",
  async () => {
    await withOwnerFixture(async ({ client, seen, cfg }) => {
      const direct = await createNodeClient(cfg, { nodeName: NODE }).residencyEvictIdle.mutate({
        node: NODE,
      });
      expect(direct).toEqual({ ok: false, reason: "Disabled" });

      seen.length = 0;
      const result = await client.callTool({
        name: TOOL,
        arguments: {
          node: NODE,
          managed: true,
          targets: [{ workload: WORKLOAD, kind: "modelrun" }],
        },
      });
      expect(result.isError).not.toBe(true);
      expect(resultOf(result)).toEqual(direct);
      expect(residencyProcedureCount(seen, "residencyEvictIdle")).toBe(1);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "ME4 unpinned owner: managed preview refuses the local endpoint alias",
  async () => {
    await withOwnerFixture(async ({ client, seen }) => {
      const result = await client.callTool({
        name: TOOL,
        arguments: { node: ALIAS, managed: true },
      });
      expect(result.isError).toBe(true);
      const payload = resultOf(result) as {
        reason?: unknown;
        node?: unknown;
        detail?: unknown;
      };
      expect(payload.reason).toBe("ManagedOwnerUnavailable");
      expect(payload.node).toBe(ALIAS);
      expect(typeof payload.detail).toBe("string");
      expect((payload.detail as string).length).toBeGreaterThan(0);
      expect(sawResidencyProcedure(seen, "residencyEvictIdle")).toBe(false);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "ME5 abort: cancelling the managed preview aborts the owner request",
  async () => {
    await withOwnerFixture(async ({ client, hanging }) => {
      const controller = new AbortController();
      const call = client.callTool(
        { name: TOOL, arguments: { node: HANGING, managed: true } },
        undefined,
        { signal: controller.signal },
      );
      const settled = call.then(
        () => "resolved",
        () => "rejected",
      );
      await hanging.received;
      controller.abort();
      expect(await settled).toBe("rejected");
      const outcome = await Promise.race([
        hanging.closed.then(() => "owner-request-aborted"),
        new Promise<string>((resolve) => {
          setTimeout(() => {
            resolve("owner-request-still-open");
          }, 3_000);
        }),
      ]);
      expect(outcome).toBe("owner-request-aborted");
    });
  },
  TEST_TIMEOUT_MS,
);
