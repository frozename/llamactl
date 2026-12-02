import { config, configSchema, tls } from "@llamactl/remote";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.control";
const SERVER_SLUG = "llamactl";
const NODE = "drain-owner";
const WORKLOAD = "drain-model";
const OPERATOR = "fixture-drain-owner-operator";
const ENV_KEYS = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "LLAMACTL_MCP_AUDIT_DIR",
] as const;

let sandbox = "";
let savedEnv: (readonly [(typeof ENV_KEYS)[number], string | undefined])[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function controlInputFrom(body: string): Record<string, unknown> {
  const queue: unknown[] = [JSON.parse(body)];
  while (queue.length > 0) {
    const value = queue.shift();
    if (Array.isArray(value)) {
      queue.push(...(value as unknown[]));
    } else if (isRecord(value)) {
      if (value["workload"] === WORKLOAD) return value;
      queue.push(...Object.values(value));
    }
  }
  throw new Error("recorded residencyControl body does not carry the workload input");
}

function onlyRecordedBody(bodies: readonly string[]): string {
  expect(bodies).toHaveLength(1);
  const body = bodies[0];
  if (body === undefined) throw new Error("unreachable: the body count was asserted");
  return body;
}

function auditLines(server: string): Record<string, unknown>[] {
  const auditDir = process.env["LLAMACTL_MCP_AUDIT_DIR"];
  if (auditDir === undefined || !existsSync(auditDir)) return [];
  const files = readdirSync(auditDir).filter((file) => file.startsWith(`${server}-`));
  const rows: Record<string, unknown>[] = [];
  for (const file of files) {
    const body = readFileSync(join(auditDir, file), "utf8");
    for (const line of body.trim().split("\n")) {
      if (line) rows.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return rows;
}

function auditInput(row: Record<string, unknown>): Record<string, unknown> | undefined {
  const input = row["input"];
  return isRecord(input) ? input : undefined;
}

async function callUnload(client: Client, args: Record<string, unknown>): Promise<void> {
  await client.callTool({
    name: TOOL,
    arguments: { node: NODE, workload: WORKLOAD, action: "unload", ...args },
  });
}

async function withPinnedOwner(
  run: (fixture: { client: Client; bodies: string[] }) => Promise<void>,
): Promise<void> {
  const cert = await tls.generateSelfSignedCert({ dir: sandbox, commonName: "127.0.0.1" });
  const bodies: string[] = [];
  const owner = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: Bun.file(cert.certPath), key: Bun.file(cert.keyPath) },
    async fetch(req): Promise<Response> {
      if (new URL(req.url).pathname.startsWith("/trpc/residencyControl")) {
        bodies.push(await req.text());
      }
      return new Response("fixture owner failure", { status: 500 });
    },
  });
  try {
    const cfg = configSchema.freshConfig();
    const cluster = cfg.clusters.at(0);
    const user = cfg.users.at(0);
    if (cluster === undefined || user === undefined) throw new Error("incomplete fixture config");
    user.token = OPERATOR;
    cluster.nodes.push({
      name: NODE,
      endpoint: `https://127.0.0.1:${String(owner.port)}`,
      certificate: cert.certPem,
      certificateFingerprint: cert.fingerprint,
      tunnelPreferred: false,
    });
    config.saveConfig(cfg);

    const server = buildMcpServer();
    const client = new Client({ name: "drain-wait-fixture", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await run({ client, bodies });
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    await owner.stop(true);
  }
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "llamactl-residency-drain-wait-"));
  savedEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, {
    DEV_STORAGE: sandbox,
    LOCAL_AI_RUNTIME_DIR: join(sandbox, "runtime"),
    LLAMACTL_WORKLOADS_DIR: join(sandbox, "workloads"),
    LLAMACTL_CONFIG: join(sandbox, "config.yaml"),
    LLAMACTL_MCP_AUDIT_DIR: join(sandbox, "audit"),
  });
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(sandbox, { recursive: true, force: true });
});

describe("llamactl.residency.control drainTimeoutMs", () => {
  test("wet unload forwards the drain wait to the owner", async () => {
    await withPinnedOwner(async ({ client, bodies }) => {
      await callUnload(client, { dryRun: false, confirm: true, drainTimeoutMs: 5000 });

      const input = controlInputFrom(onlyRecordedBody(bodies));
      expect(input).toMatchObject({
        action: "unload",
        workload: WORKLOAD,
        dryRun: false,
        confirm: true,
        drainTimeoutMs: 5000,
      });
    });
  });

  test("dry-run unload preview forwards the drain wait to the owner", async () => {
    await withPinnedOwner(async ({ client, bodies }) => {
      await callUnload(client, { dryRun: true, drainTimeoutMs: 2000 });

      const input = controlInputFrom(onlyRecordedBody(bodies));
      expect(input).toMatchObject({
        action: "unload",
        workload: WORKLOAD,
        dryRun: true,
        drainTimeoutMs: 2000,
      });
    });
  });

  test("audit input records the drain wait", async () => {
    await withPinnedOwner(async ({ client }) => {
      await callUnload(client, { dryRun: false, confirm: true, drainTimeoutMs: 5000 });

      const row = auditLines(SERVER_SLUG).find(
        (candidate) =>
          candidate["tool"] === TOOL && auditInput(candidate)?.["drainTimeoutMs"] === 5000,
      );
      expect(row).toBeDefined();
      expect(row === undefined ? undefined : auditInput(row)).toMatchObject({
        drainTimeoutMs: 5000,
      });
    });
  });

  test("omitted drain wait stays absent and the advertised schema includes it", async () => {
    await withPinnedOwner(async ({ client, bodies }) => {
      await callUnload(client, { dryRun: false, confirm: true });

      const input = controlInputFrom(onlyRecordedBody(bodies));
      expect("drainTimeoutMs" in input).toBe(false);

      const tool = (await client.listTools()).tools.find((candidate) => candidate.name === TOOL);
      const schema = tool?.inputSchema as { properties?: Record<string, unknown> } | undefined;
      expect(schema?.properties?.["drainTimeoutMs"]).toBeDefined();
    });
  });
});
