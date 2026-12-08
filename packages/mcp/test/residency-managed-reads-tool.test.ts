// #284 (DF-11): managed owner routing for the read-only residency status and
// plan MCP tools. The fixture is hermetic: all llamactl state lives under a
// temporary directory and the only network peer is the in-process owner agent.
import {
  auth,
  config,
  configSchema,
  createNodeClient,
  noderunStore,
  router,
  startManagedAgentServer,
  tls,
  workloadStore,
} from "@llamactl/remote";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const STATUS_TOOL = "llamactl.residency.status";
const PLAN_TOOL = "llamactl.residency.plan";
const NODE = "managed-owner";
const ALIAS = "local-alias";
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

type OwnerFixture = {
  client: Client;
  seen: string[];
  requests: URL[];
  cfg: ReturnType<typeof configSchema.freshConfig>;
};

async function withOwnerFixture(run: (fixture: OwnerFixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-managed-reads-"));
  const restore = configure(dir);
  const seen: string[] = [];
  const requests: URL[] = [];
  const server = buildMcpServer();
  const client = new Client({ name: "managed-reads-fixture", version: "1" });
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
          requests.push(new URL(url.href));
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
    await run({ client, seen, requests, cfg });
  } finally {
    await client.close();
    await server.close();
    await owner?.stop();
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

function residencyStatusInputs(requests: readonly URL[]): string[] {
  return requests
    .filter((request) => request.pathname.startsWith("/trpc/residencyStatus"))
    .map((request) => request.searchParams.get("input") ?? "");
}

test(
  "M1: managed residency status reads the authenticated owner",
  async () => {
    await withOwnerFixture(async ({ client, seen }) => {
      const managedResult = await client.callTool({
        name: STATUS_TOOL,
        arguments: { node: NODE, managed: true },
      });
      expect(managedResult.isError).not.toBe(true);
      const managedParsed = resultOf(managedResult) as {
        managed?: { ownerNodeId?: unknown };
      };
      expect(managedParsed.managed?.ownerNodeId).toBe(NODE);
      expect(sawResidencyProcedure(seen, "residencyStatus")).toBe(true);

      const remoteReads = residencyProcedureCount(seen, "residencyStatus");
      const localResult = await client.callTool({
        name: STATUS_TOOL,
        arguments: { node: NODE },
      });
      expect(localResult.isError).not.toBe(true);
      const localParsed = resultOf(localResult) as Record<string, unknown>;
      expect("managed" in localParsed).toBe(false);
      expect(residencyProcedureCount(seen, "residencyStatus")).toBe(remoteReads);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "M2: managed residency plan reads the authenticated owner",
  async () => {
    await withOwnerFixture(async ({ client, seen, cfg }) => {
      const direct = createNodeClient(cfg, { nodeName: NODE });
      const directPlan = await direct.residencyPlan.query({ node: NODE, to: "code" });
      expect(directPlan.ok).toBe(true);
      expect(directPlan.servingNode).toBe(NODE);
      expect(directPlan.storeAppliesToNode).toBe(true);

      seen.length = 0;
      const result = await client.callTool({
        name: PLAN_TOOL,
        arguments: { node: NODE, to: "code", managed: true },
      });
      expect(result.isError).not.toBe(true);
      const parsed = resultOf(result) as {
        ok?: unknown;
        servingNode?: unknown;
        storeAppliesToNode?: unknown;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.servingNode).toBe(NODE);
      expect(parsed.storeAppliesToNode).toBe(true);
      expect(sawResidencyProcedure(seen, "residencyPlan")).toBe(true);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "M2b: managed residency plan forwards from to the authenticated owner",
  async () => {
    await withOwnerFixture(async ({ client, seen, cfg }) => {
      const direct = createNodeClient(cfg, { nodeName: NODE });
      const directPlan = await direct.residencyPlan.query({ node: NODE, to: "code", from: "chat" });
      if (!directPlan.ok) throw new Error(`direct plan refused: ${directPlan.reason}`);
      expect(directPlan.from).toBe("chat");
      const inferredPlan = await direct.residencyPlan.query({ node: NODE, to: "code" });
      if (!inferredPlan.ok) throw new Error(`inferred plan refused: ${inferredPlan.reason}`);
      expect(inferredPlan.from).not.toBe("chat");

      seen.length = 0;
      const result = await client.callTool({
        name: PLAN_TOOL,
        arguments: { node: NODE, to: "code", from: "chat", managed: true },
      });
      expect(result.isError).not.toBe(true);
      const parsed = resultOf(result) as { from?: unknown; servingNode?: unknown };
      expect(parsed.from).toBe("chat");
      expect(parsed.servingNode).toBe(NODE);
      expect(sawResidencyProcedure(seen, "residencyPlan")).toBe(true);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "M3a: managed residency status refuses a non-agent node",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const result = await client.callTool({
        name: STATUS_TOOL,
        arguments: { node: ALIAS, managed: true },
      });
      expect(result.isError).toBe(true);
      expect(resultOf(result)).toEqual({
        reason: "ManagedOwnerUnavailable",
        node: ALIAS,
        detail: "name an authenticated managed agent",
      });
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "M3b: managed residency plan refuses a non-agent node",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const result = await client.callTool({
        name: PLAN_TOOL,
        arguments: { node: ALIAS, to: "code", managed: true },
      });
      expect(result.isError).toBe(true);
      expect(resultOf(result)).toEqual({
        reason: "ManagedOwnerUnavailable",
        node: ALIAS,
        detail: "name an authenticated managed agent",
      });
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "M4: residency read tools advertise the managed input",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const tools = (await client.listTools()).tools;
      const status = tools.find((tool) => tool.name === STATUS_TOOL);
      const plan = tools.find((tool) => tool.name === PLAN_TOOL);
      const statusSchema = (status?.inputSchema ?? {}) as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      const planSchema = (plan?.inputSchema ?? {}) as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      expect(statusSchema.properties).toHaveProperty("managed");
      expect(planSchema.properties).toHaveProperty("managed");
      expect(planSchema.required).toEqual(["node", "to"]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "G1: status advertises includeGenerations",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const tool = (await client.listTools()).tools.find(
        (candidate) => candidate.name === STATUS_TOOL,
      );
      const schema = (tool?.inputSchema ?? {}) as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      const includeGenerations = schema.properties?.["includeGenerations"] as
        | { type?: unknown }
        | undefined;

      expect(includeGenerations?.type).toBe("boolean");
      expect(schema.required).toEqual(["node"]);
      expect(tool?.description ?? "").toContain("includeGenerations");
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "G2: managed status forwards includeGenerations to the owner",
  async () => {
    await withOwnerFixture(async ({ client, requests }) => {
      const result = await client.callTool({
        name: STATUS_TOOL,
        arguments: { node: NODE, managed: true, includeGenerations: true },
      });

      expect(result.isError).not.toBe(true);
      const parsed = resultOf(result) as { managed?: { ownerNodeId?: unknown } };
      expect(parsed.managed?.ownerNodeId).toBe(NODE);
      expect(
        residencyStatusInputs(requests).some((input) =>
          input.includes('"includeGenerations":true'),
        ),
      ).toBe(true);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "G3: managed status omits includeGenerations unless it is true",
  async () => {
    await withOwnerFixture(async ({ client, requests }) => {
      const omitted = await client.callTool({
        name: STATUS_TOOL,
        arguments: { node: NODE, managed: true },
      });
      const explicitFalse = await client.callTool({
        name: STATUS_TOOL,
        arguments: { node: NODE, managed: true, includeGenerations: false },
      });

      expect(omitted.isError).not.toBe(true);
      expect(explicitFalse.isError).not.toBe(true);
      const inputs = residencyStatusInputs(requests);
      expect(inputs).toHaveLength(2);
      for (const input of inputs) {
        expect(input).not.toContain("includeGenerations");
      }
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "G4: local status accepts includeGenerations without reading the owner",
  async () => {
    await withOwnerFixture(async ({ client, requests }) => {
      const ownerReads = residencyStatusInputs(requests).length;
      const result = await client.callTool({
        name: STATUS_TOOL,
        arguments: { node: NODE, includeGenerations: true },
      });

      expect(result.isError).not.toBe(true);
      const parsed = resultOf(result) as Record<string, unknown>;
      expect("nativeGenerations" in parsed).toBe(false);
      expect(residencyStatusInputs(requests)).toHaveLength(ownerReads);
    });
  },
  TEST_TIMEOUT_MS,
);

// The local path builds its caller via router.createCaller({}) at call time,
// and this process has no managed owner, so the forwarded key changes nothing
// observable in the real result. A recording caller pins the input instead.
test(
  "G5: local status forwards includeGenerations to the local procedure",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const recorded: unknown[] = [];
      const spy = spyOn(router, "createCaller").mockImplementation(((): {
        residencyStatus: (input: unknown) => Promise<unknown>;
      } => ({
        residencyStatus: (input: unknown): Promise<unknown> => {
          recorded.push(input);
          return Promise.resolve({ recorded: recorded.length });
        },
      })) as unknown as typeof router.createCaller);
      try {
        const withKey = await client.callTool({
          name: STATUS_TOOL,
          arguments: { node: NODE, includeGenerations: true },
        });
        const withoutKey = await client.callTool({
          name: STATUS_TOOL,
          arguments: { node: NODE, includeGenerations: false },
        });

        expect(resultOf(withKey)).toEqual({ recorded: 1 });
        expect(resultOf(withoutKey)).toEqual({ recorded: 2 });
        expect(recorded).toEqual([{ node: NODE, includeGenerations: true }, { node: NODE }]);
      } finally {
        spy.mockRestore();
      }
    });
  },
  TEST_TIMEOUT_MS,
);
