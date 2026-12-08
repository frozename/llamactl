// #284 (DF-11): managed owner routing for the residency forceUnload MCP
// tool. The fixture is hermetic: all llamactl state lives under a temporary
// directory and the only network peer is the in-process owner agent.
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
import { tmpdir } from "node:os";
import { join } from "node:path";

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.forceUnload";
const NODE = "managed-force-unload-owner";
const ALIAS = "managed-force-unload-alias";
const WORKLOAD = "managed-force-unload-model";
const MISSING = "managed-force-unload-missing";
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
  target: { kind: rel, value: managed-force-unload-fixture.gguf }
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

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

function rawText(result: ToolResult): string {
  const first: unknown = Array.isArray(result.content) ? result.content[0] : null;
  if (
    first === null ||
    typeof first !== "object" ||
    !("text" in first) ||
    typeof first.text !== "string"
  ) {
    throw new Error("MCP tool did not return a text result");
  }
  return first.text;
}

function resultOf(result: ToolResult): unknown {
  return JSON.parse(rawText(result)) as unknown;
}

type OwnerFixture = {
  client: Client;
  seen: string[];
  cfg: ReturnType<typeof configSchema.freshConfig>;
  auditDir: string;
};

async function withOwnerFixture(run: (fixture: OwnerFixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-managed-force-unload-"));
  const restore = configure(dir);
  const seen: string[] = [];
  const server = buildMcpServer();
  const client = new Client({ name: "managed-force-unload-fixture", version: "1" });
  let owner: Awaited<ReturnType<typeof startManagedAgentServer>> | undefined;
  try {
    const cert = await tls.generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
    // The owner's journals.install writes the managed-residency-v1 marker into
    // this shared LOCAL_AI_RUNTIME_DIR. Because of that, router
    // residencyForceUnload refuses with ManagedForceUnloadRequiresOwner both on
    // the owner and on the MCP process's own local wet path.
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

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run({ client, seen, cfg, auditDir: join(dir, "audit") });
  } finally {
    await client.close();
    await server.close();
    await owner?.stop();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
}

function procedureNames(seen: readonly string[]): string[] {
  return seen.flatMap((pathname) => {
    if (!pathname.startsWith("/trpc/")) return [];
    return pathname.slice("/trpc/".length).split(",");
  });
}

function residencyProcedureCount(seen: readonly string[], procedure: string): number {
  return procedureNames(seen).filter((name) => name === procedure).length;
}

function forceUnloadCallCount(seen: readonly string[]): number {
  return (
    residencyProcedureCount(seen, "residencyForceUnload") +
    residencyProcedureCount(seen, "residencyForceUnloadPreview")
  );
}

function auditLines(auditDir: string): Record<string, unknown>[] {
  if (!existsSync(auditDir)) return [];
  const files = readdirSync(auditDir).filter((file) => file.startsWith("llamactl-"));
  const out: Record<string, unknown>[] = [];
  for (const file of files) {
    const body = readFileSync(join(auditDir, file), "utf8");
    for (const line of body.trim().split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

function rowInput(row: Record<string, unknown>): Record<string, unknown> | undefined {
  const input = row["input"];
  return typeof input === "object" && input !== null
    ? (input as Record<string, unknown>)
    : undefined;
}

test(
  "MF1 listing: managed routing inputs and refusal contract are advertised",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const tool = (await client.listTools()).tools.find((candidate) => candidate.name === TOOL);
      expect(tool).toBeDefined();
      const schema = (tool?.inputSchema ?? {}) as { properties?: Record<string, unknown> };
      expect(Object.keys(schema.properties ?? {})).toEqual([
        "workload",
        "reason",
        "confirm",
        "dryRun",
        "managed",
        "node",
      ]);
      const description = tool?.description ?? "";
      for (const pin of [
        "managed: true",
        "ManagedOwnerUnavailable",
        "ManagedForceUnloadRequiresOwner",
        "MCP server's own process",
      ]) {
        expect(description).toContain(pin);
      }
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MF2 managed preview: reaches the owner and returns or translates the owner's answer",
  async () => {
    await withOwnerFixture(async ({ client, seen, cfg }) => {
      const owner = createNodeClient(cfg, { nodeName: NODE });
      let direct: { ok: "value"; v: { ok: boolean } } | { ok: "error"; message: string };
      try {
        direct = {
          ok: "value",
          v: await owner.residencyForceUnloadPreview.query({
            workload: MISSING,
            reason: "drill",
          }),
        };
      } catch (error) {
        direct = {
          ok: "error",
          message: error instanceof Error ? error.message : String(error),
        };
      }

      seen.length = 0;
      const result = await client.callTool({
        name: TOOL,
        arguments: { workload: MISSING, reason: "drill", dryRun: true, managed: true, node: NODE },
      });
      expect(residencyProcedureCount(seen, "residencyForceUnloadPreview")).toBe(1);
      expect(residencyProcedureCount(seen, "residencyForceUnload")).toBe(0);

      if (direct.ok === "value") {
        expect(resultOf(result)).toEqual(direct.v);
        if (!direct.v.ok) expect(result.isError).toBe(true);
        else expect(result.isError).toBeFalsy();
      } else {
        expect(result.isError).toBe(true);
        expect(resultOf(result)).toEqual({
          reason: "ManagedOwnerUnavailable",
          node: NODE,
          detail: direct.message,
        });
      }

      seen.length = 0;
      await client.callTool({
        name: TOOL,
        arguments: { workload: MISSING, reason: "drill", dryRun: true },
      });
      expect(residencyProcedureCount(seen, "residencyForceUnloadPreview")).toBe(0);
      expect(residencyProcedureCount(seen, "residencyForceUnload")).toBe(0);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MF3 managed wet: the owner's marker refusal is translated after exactly one owner call",
  async () => {
    await withOwnerFixture(async ({ client, seen, cfg }) => {
      const owner = createNodeClient(cfg, { nodeName: NODE });
      const directCall = owner.residencyForceUnload.mutate({
        workload: MISSING,
        reason: "drill",
        confirm: true,
      });
      let detail = "";
      try {
        await directCall;
      } catch (error) {
        detail = error instanceof Error ? error.message : String(error);
      }
      expect(detail).toContain("ManagedForceUnloadRequiresOwner");

      seen.length = 0;
      const result = await client.callTool({
        name: TOOL,
        arguments: {
          workload: MISSING,
          reason: "drill",
          confirm: true,
          managed: true,
          node: NODE,
        },
      });
      expect(residencyProcedureCount(seen, "residencyForceUnload")).toBe(1);
      expect(residencyProcedureCount(seen, "residencyForceUnloadPreview")).toBe(0);

      expect(result.isError).toBe(true);
      expect(resultOf(result)).toEqual({
        reason: "ManagedOwnerUnavailable",
        node: NODE,
        detail,
      });
      expect(detail).toContain("ManagedForceUnloadRequiresOwner");

      seen.length = 0;
      await client.callTool({
        name: TOOL,
        arguments: { workload: MISSING, reason: "drill", confirm: true, node: NODE },
      });
      expect(residencyProcedureCount(seen, "residencyForceUnload")).toBe(0);
      expect(residencyProcedureCount(seen, "residencyForceUnloadPreview")).toBe(0);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MF4 confirm gate: the refusal comes before any managed owner contact",
  async () => {
    await withOwnerFixture(async ({ client, seen }) => {
      const result = await client.callTool({
        name: TOOL,
        arguments: { workload: MISSING, reason: "drill", managed: true, node: NODE },
      });

      expect(result.isError).toBe(true);
      expect(rawText(result)).toContain("refusing without confirm: true");
      expect(forceUnloadCallCount(seen)).toBe(0);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MF5 unpinned alias: managed routing refuses before choosing a local endpoint",
  async () => {
    await withOwnerFixture(async ({ client, seen }) => {
      const result = await client.callTool({
        name: TOOL,
        arguments: { workload: MISSING, reason: "drill", dryRun: true, managed: true, node: ALIAS },
      });

      expect(forceUnloadCallCount(seen)).toBe(0);
      const text = rawText(result);
      expect(text).toContain("ManagedOwnerUnavailable");
      const payload = JSON.parse(text) as Record<string, unknown>;
      expect(payload["reason"]).toBe("ManagedOwnerUnavailable");
      expect(payload["node"]).toBe(ALIAS);
      expect(typeof payload["detail"]).toBe("string");
      expect((payload["detail"] as string).length).toBeGreaterThan(0);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MF6 missing node: managed routing refuses before the local wet path",
  async () => {
    await withOwnerFixture(async ({ client, auditDir }) => {
      const result = await client.callTool({
        name: TOOL,
        arguments: { workload: MISSING, reason: "drill", confirm: true, managed: true },
      });

      const text = rawText(result);
      expect(text).toContain("ManagedOwnerUnavailable");
      expect(result.isError).toBe(true);
      expect(resultOf(result)).toEqual({
        reason: "ManagedOwnerUnavailable",
        detail: "managed: true requires node",
      });
      expect(
        auditLines(auditDir).some((row) => {
          const input = rowInput(row);
          return (
            row["tool"] === TOOL &&
            input?.["workload"] === MISSING &&
            row["dryRun"] === false &&
            !("managed" in input)
          );
        }),
      ).toBe(false);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MF7 audit: managed preview and wet calls keep their routing inputs and payloads",
  async () => {
    await withOwnerFixture(async ({ client, auditDir }) => {
      const previewResult = await client.callTool({
        name: TOOL,
        arguments: { workload: MISSING, reason: "drill", dryRun: true, managed: true, node: NODE },
      });
      const wetResult = await client.callTool({
        name: TOOL,
        arguments: {
          workload: MISSING,
          reason: "drill",
          confirm: true,
          managed: true,
          node: NODE,
        },
      });

      const rows = auditLines(auditDir);
      const managedRows = rows.filter((row) => {
        const input = rowInput(row);
        return row["tool"] === TOOL && input?.["managed"] === true;
      });
      expect(managedRows).toHaveLength(2);

      const previewPayload = resultOf(previewResult);
      const wetPayload = resultOf(wetResult);
      const previewRow = managedRows.find((row) => row["dryRun"] === true);
      const wetRow = managedRows.find((row) => row["dryRun"] === false);
      expect(previewRow?.["input"]).toEqual({
        dryRun: true,
        workload: MISSING,
        reason: "drill",
        managed: true,
        node: NODE,
      });
      expect(previewRow?.["result"]).toEqual(previewPayload);
      expect(wetRow?.["input"]).toEqual({
        dryRun: false,
        workload: MISSING,
        reason: "drill",
        managed: true,
        node: NODE,
      });
      expect(wetRow?.["result"]).toEqual(wetPayload);
    });
  },
  TEST_TIMEOUT_MS,
);
