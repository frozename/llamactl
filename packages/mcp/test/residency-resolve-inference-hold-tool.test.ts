// The llamactl.residency.resolveInferenceHold MCP tool: confirm gating, the
// dryRun preview projection and managed routing to an authenticated agent.
// The fixture is hermetic: llamactl state lives under a temporary directory
// and the only network peer is an in-process TLS agent whose recovery is a
// recording stub.
import { auth, config, configSchema, startAgentServer, tls } from "@llamactl/remote";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.resolveInferenceHold";
const NODE = "resolve-hold-owner";
const OPERATOR = "fixture-owner-operator";
const TEST_TIMEOUT_MS = 30_000;

const RESOLVED = {
  ok: true,
  outcome: "resolved" as const,
  workload: "w1",
  group: "metal",
  holdsDeleted: 1,
  auditSeq: 3,
  fenceCleared: true,
};

const PREVIEW = {
  ok: true,
  outcome: "would_resolve" as const,
  workload: "w1",
  group: "metal",
  wouldDeleteHoldIds: ["h1"],
  wouldClearFence: true,
};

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
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  };
}

function auditLines(auditDir: string): Record<string, unknown>[] {
  if (!existsSync(auditDir)) return [];
  return readdirSync(auditDir).flatMap((file) =>
    readFileSync(join(auditDir, file), "utf8")
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  );
}

type Fixture = {
  client: Client;
  seen: string[];
  resolveInputs: unknown[];
  previewInputs: unknown[];
  auditDir: string;
};

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-mcp-resolve-hold-"));
  const restore = configure(dir);
  const seen: string[] = [];
  const resolveInputs: unknown[] = [];
  const previewInputs: unknown[] = [];
  const server = buildMcpServer();
  const client = new Client({ name: "resolve-hold-fixture", version: "1" });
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
      inferenceHoldRecovery: {
        resolve: (input) => {
          resolveInputs.push(input);
          return Promise.resolve(RESOLVED);
        },
        preview: (input) => {
          previewInputs.push(input);
          return Promise.resolve(PREVIEW);
        },
        verify: () => Promise.resolve(false),
        handleFenced: (): void => undefined,
      },
    });
    const cfg = configSchema.freshConfig();
    const cluster = cfg.clusters.at(0);
    const user = cfg.users.at(0);
    if (cluster === undefined || user === undefined) {
      throw new Error("fixture kubeconfig incomplete");
    }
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
    await run({ client, seen, resolveInputs, previewInputs, auditDir: join(dir, "audit") });
  } finally {
    await client.close();
    await server.close();
    await agent?.stop();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
}

function procedureNames(seen: readonly string[]): string[] {
  return seen.flatMap((pathname) =>
    pathname.startsWith("/trpc/") ? pathname.slice("/trpc/".length).split(",") : [],
  );
}

test(
  "RT1 the tool advertises the dryRun, managed and node inputs as a destructive operator tool",
  async () => {
    await withFixture(async ({ client }) => {
      const tool = (await client.listTools()).tools.find((candidate) => candidate.name === TOOL);
      const properties = Object.keys(
        (tool?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
      ).sort();
      expect(properties).toEqual(["confirm", "dryRun", "managed", "node", "reason", "workload"]);
      expect(tool?.annotations?.destructiveHint).toBe(true);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "RT2 the wet call refuses without confirm before contacting any owner",
  async () => {
    await withFixture(async ({ client, seen, resolveInputs, auditDir }) => {
      const result = await client.callTool({
        name: TOOL,
        arguments: { workload: "w1", reason: "drill", managed: true, node: NODE },
      });
      expect(result.isError).toBe(true);
      expect(rawText(result)).toContain("refusing without confirm: true");
      expect(procedureNames(seen)).toEqual([]);
      expect(resolveInputs).toEqual([]);
      expect(auditLines(auditDir)).toEqual([]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "RT3 managed resolution reaches the owner's recovery and passes its payload through",
  async () => {
    await withFixture(async ({ client, seen, resolveInputs, previewInputs, auditDir }) => {
      const result = await client.callTool({
        name: TOOL,
        arguments: { workload: "w1", reason: "drill", confirm: true, managed: true, node: NODE },
      });
      expect(result.isError).toBeFalsy();
      expect(resultOf(result)).toEqual(RESOLVED);
      expect(procedureNames(seen)).toEqual(["residencyResolveInferenceHold"]);
      expect(resolveInputs).toEqual([{ workload: "w1", reason: "drill" }]);
      expect(previewInputs).toEqual([]);
      expect(auditLines(auditDir)).toMatchObject([
        {
          tool: TOOL,
          input: { workload: "w1", reason: "drill", managed: true, node: NODE },
          dryRun: false,
          result: RESOLVED,
        },
      ]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "RT4 a managed dryRun sends only the read-only preview, without confirm",
  async () => {
    await withFixture(async ({ client, seen, resolveInputs, previewInputs, auditDir }) => {
      const result = await client.callTool({
        name: TOOL,
        arguments: { workload: "w1", reason: "drill", dryRun: true, managed: true, node: NODE },
      });
      expect(result.isError).toBeFalsy();
      expect(resultOf(result)).toEqual(PREVIEW);
      expect(procedureNames(seen)).toEqual(["residencyResolveInferenceHoldPreview"]);
      expect(previewInputs).toEqual([{ workload: "w1" }]);
      expect(resolveInputs).toEqual([]);
      expect(auditLines(auditDir)).toMatchObject([{ tool: TOOL, dryRun: true, result: PREVIEW }]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "RT5 managed without a usable node returns ManagedOwnerUnavailable",
  async () => {
    await withFixture(async ({ client, seen }) => {
      const missing = await client.callTool({
        name: TOOL,
        arguments: { workload: "w1", reason: "drill", dryRun: true, managed: true },
      });
      expect(missing.isError).toBe(true);
      expect(resultOf(missing)).toMatchObject({ reason: "ManagedOwnerUnavailable" });

      const unknown = await client.callTool({
        name: TOOL,
        arguments: {
          workload: "w1",
          reason: "drill",
          confirm: true,
          managed: true,
          node: "no-such-node",
        },
      });
      expect(unknown.isError).toBe(true);
      expect(resultOf(unknown)).toMatchObject({
        reason: "ManagedOwnerUnavailable",
        node: "no-such-node",
      });
      expect(procedureNames(seen)).toEqual([]);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "RT6 without managed the MCP process has no hold journal and refuses",
  async () => {
    await withFixture(async ({ client, seen }) => {
      for (const extra of [{ confirm: true }, { dryRun: true }]) {
        const result = await client.callTool({
          name: TOOL,
          arguments: { workload: "w1", reason: "drill", ...extra },
        });
        expect(result.isError).toBe(true);
        expect(rawText(result)).toContain("ManagedInferenceHoldRecoveryUnavailable");
      }
      expect(procedureNames(seen)).toEqual([]);
    });
  },
  TEST_TIMEOUT_MS,
);
