// #284 (DF-11): managed forceUnload routing passes owner refusals through
// unchanged when the authenticated agent is not itself a managed runtime.
import { hasManagedRuntimeMarker } from "@llamactl/core/residency/managed-runtime";
import {
  auth,
  config,
  configSchema,
  createNodeClient,
  noderunStore,
  startAgentServer,
  tls,
  workloadStore,
} from "@llamactl/remote";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.forceUnload";
const NODE = "force-unload-passthrough-agent";
const WORKLOAD = "force-unload-passthrough-model";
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
  target: { kind: rel, value: force-unload-passthrough-fixture.gguf }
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

type AgentFixture = {
  client: Client;
  seen: string[];
  cfg: ReturnType<typeof configSchema.freshConfig>;
  runtimeDir: string;
};

async function withAgentFixture(run: (fixture: AgentFixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-force-unload-passthrough-"));
  const restore = configure(dir);
  const seen: string[] = [];
  const server = buildMcpServer();
  const client = new Client({ name: "force-unload-passthrough-fixture", version: "1" });
  let agent: ReturnType<typeof startAgentServer> | undefined;
  try {
    const cert = await tls.generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
    agent = startAgentServer({
      tls: { certPath: cert.certPath, keyPath: cert.keyPath },
      tokenHash: auth.hashToken(OPERATOR),
      advertiseMdns: false,
      onRequest: ({ pathname }) => {
        seen.push(pathname);
      },
    });
    const cfg = configSchema.freshConfig();
    const cluster = cfg.clusters.at(0);
    const user = cfg.users.at(0);
    if (cluster === undefined || user === undefined)
      throw new Error("fixture kubeconfig incomplete");
    user.token = OPERATOR;
    cluster.nodes.push({
      name: NODE,
      endpoint: agent.url,
      certificate: cert.certPem,
      certificateFingerprint: cert.fingerprint,
      tunnelPreferred: false,
    });
    config.saveConfig(cfg);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run({ client, seen, cfg, runtimeDir: join(dir, "runtime") });
  } finally {
    await client.close();
    await server.close();
    await agent?.stop();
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

test(
  "MP0 fixture guard: the plain agent never installs the managed runtime marker",
  async () => {
    await withAgentFixture(({ runtimeDir }) => {
      expect(hasManagedRuntimeMarker(runtimeDir)).toBe(false);
      return Promise.resolve();
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MP1 wet pass-through: an unmarked owner's refusal is returned unchanged",
  async () => {
    await withAgentFixture(async ({ client, seen, cfg }) => {
      const direct = await createNodeClient(cfg, { nodeName: NODE }).residencyForceUnload.mutate({
        workload: MISSING,
        reason: "drill",
        confirm: true,
      });
      expect(direct.ok).toBe(false);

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

      expect(result.isError).toBe(true);
      expect(resultOf(result)).toEqual(direct);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MP2 preview pass-through: an unmarked owner's dry-run answer is returned unchanged",
  async () => {
    await withAgentFixture(async ({ client, seen, cfg }) => {
      const direct = await createNodeClient(cfg, {
        nodeName: NODE,
      }).residencyForceUnloadPreview.query({ workload: MISSING, reason: "drill" });

      seen.length = 0;
      const result = await client.callTool({
        name: TOOL,
        arguments: { workload: MISSING, reason: "drill", dryRun: true, managed: true, node: NODE },
      });
      expect(residencyProcedureCount(seen, "residencyForceUnloadPreview")).toBe(1);
      expect(residencyProcedureCount(seen, "residencyForceUnload")).toBe(0);

      expect(resultOf(result)).toEqual(direct);
      if (direct.ok) expect(result.isError).toBeFalsy();
      else expect(result.isError).toBe(true);
    });
  },
  TEST_TIMEOUT_MS,
);
