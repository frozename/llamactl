// #284 (DF-11): managed owner routing for the residency cancelOperation MCP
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
import { dirname, join } from "node:path";

import { __setResidencyApplyProfileStepsForTests } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.cancelOperation";
const NODE = "managed-owner";
const ALIAS = "local-alias";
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
    throw new Error("MCP tool did not return a text result");
  }
  return first.text;
}

type OwnerFixture = {
  client: Client;
  seen: string[];
  cfg: ReturnType<typeof configSchema.freshConfig>;
  auditDir: string;
};

function auditLines(auditDir: string): Record<string, unknown>[] {
  if (!existsSync(auditDir)) return [];
  const out: Record<string, unknown>[] = [];
  for (const f of readdirSync(auditDir).filter((name) => name.startsWith("llamactl-"))) {
    for (const line of readFileSync(join(auditDir, f), "utf8").trim().split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

function cancelAuditLines(auditDir: string): Record<string, unknown>[] {
  return auditLines(auditDir).filter((line) => line["tool"] === TOOL);
}

async function withOwnerFixture(run: (fixture: OwnerFixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-managed-cancel-"));
  const restore = configure(dir);
  const seen: string[] = [];
  const server = buildMcpServer();
  const client = new Client({ name: "managed-cancel-fixture", version: "1" });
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

function residencyProcedureCount(seen: readonly string[], procedure: string): number {
  const prefix = `/trpc/${procedure}`;
  return seen.filter((pathname) => pathname.startsWith(prefix)).length;
}

test(
  "MC1: cancelOperation advertises the managed owner input",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const tools = (await client.listTools()).tools;
      const tool = tools.find((candidate) => candidate.name === TOOL);
      const schema = (tool?.inputSchema ?? {}) as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      expect(schema.properties).toHaveProperty("managed");
      expect(schema.properties).toHaveProperty("node");
      expect(schema.required).toEqual(["operationId"]);
      expect(tool?.annotations?.destructiveHint).toBe(true);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MC2: managed dry-run previews through the authenticated owner",
  async () => {
    await withOwnerFixture(async ({ client, seen, cfg }) => {
      const nodeClient = createNodeClient(cfg, { nodeName: NODE });
      const direct = await nodeClient.residencyCancelOperationPreview.query({
        operationId: "op-missing",
      });
      expect(direct.outcome).toBe("not-found");
      expect(direct.dryRun).toBe(true);

      seen.length = 0;
      const result = await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", dryRun: true, managed: true, node: NODE },
      });
      expect(result.isError).toBe(true);
      expect(resultOf(result)).toEqual(direct);
      expect(
        seen.some((pathname) => pathname.startsWith("/trpc/residencyCancelOperationPreview")),
      ).toBe(true);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MC3: managed wet cancel reaches the authenticated owner mutation",
  async () => {
    await withOwnerFixture(async ({ client, seen }) => {
      seen.length = 0;
      const result = await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", confirm: true, managed: true, node: NODE },
      });
      expect(result.isError).toBe(true);
      const parsed = resultOf(result) as { outcome?: unknown; operationId?: unknown };
      expect(parsed.outcome).toBe("not-found");
      expect(parsed.operationId).toBe("op-missing");
      expect(
        seen.some(
          (pathname) =>
            pathname.startsWith("/trpc/residencyCancelOperation") &&
            !pathname.startsWith("/trpc/residencyCancelOperationPreview"),
        ),
      ).toBe(true);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MC4: managed cancel refuses a non-agent node",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const result = await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", dryRun: true, managed: true, node: ALIAS },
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
  "MC5: managed cancel refuses a missing node before any owner call",
  async () => {
    await withOwnerFixture(async ({ client, seen }) => {
      const result = await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", dryRun: true, managed: true },
      });
      expect(result.isError).toBe(true);
      expect(resultOf(result)).toEqual({
        reason: "ManagedOwnerUnavailable",
        detail: "managed: true requires node",
      });
      expect(seen.some((pathname) => pathname.startsWith("/trpc/residencyCancelOperation"))).toBe(
        false,
      );
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MC5b: managed wet cancel refuses a missing node before any owner call",
  async () => {
    await withOwnerFixture(async ({ client, seen }) => {
      const result = await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", confirm: true, managed: true },
      });
      expect(result.isError).toBe(true);
      expect(resultOf(result)).toEqual({
        reason: "ManagedOwnerUnavailable",
        detail: "managed: true requires node",
      });
      expect(seen.some((pathname) => pathname.startsWith("/trpc/residencyCancelOperation"))).toBe(
        false,
      );
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MC6: the confirm gate runs before the owner is contacted",
  async () => {
    await withOwnerFixture(async ({ client, seen }) => {
      seen.length = 0;
      const result = await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", managed: true, node: NODE },
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("refusing without confirm: true");
      expect(seen.some((pathname) => pathname.startsWith("/trpc/residencyCancelOperation"))).toBe(
        false,
      );
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MC7: unmanaged dry-run stays process-local",
  async () => {
    await withOwnerFixture(async ({ client, seen }) => {
      const remoteReads = residencyProcedureCount(seen, "residencyCancelOperationPreview");
      const result = await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", dryRun: true, node: NODE },
      });
      expect(result.isError).toBe(true);
      expect(residencyProcedureCount(seen, "residencyCancelOperationPreview")).toBe(remoteReads);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MC8: managed dry-run and wet cancel audit the owner result",
  async () => {
    await withOwnerFixture(async ({ client, auditDir }) => {
      const preview = await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", dryRun: true, managed: true, node: NODE },
      });
      const wet = await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", confirm: true, managed: true, node: NODE },
      });
      const lines = cancelAuditLines(auditDir);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatchObject({
        dryRun: true,
        input: { operationId: "op-missing", dryRun: true, managed: true, node: NODE },
      });
      expect(lines[0]?.["result"]).toEqual(resultOf(preview));
      expect(lines[1]).toMatchObject({
        dryRun: false,
        input: { operationId: "op-missing", managed: true, node: NODE },
      });
      expect(lines[1]?.["result"]).toEqual(resultOf(wet));
      expect(lines[1]?.["result"]).toMatchObject({ outcome: "not-found" });
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "MC9: a missing node is audited with its refusal as result",
  async () => {
    await withOwnerFixture(async ({ client, auditDir }) => {
      await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", dryRun: true, managed: true },
      });
      await client.callTool({
        name: TOOL,
        arguments: { operationId: "op-missing", confirm: true, managed: true },
      });
      const refusal = { reason: "ManagedOwnerUnavailable", detail: "managed: true requires node" };
      expect(cancelAuditLines(auditDir).map((line) => line["result"])).toEqual([refusal, refusal]);
    });
  },
  TEST_TIMEOUT_MS,
);

// Seeds a profile switch on the managed owner with no victims: selecting
// profile code only starts the stopped code-b within NODE's budget. The owner's
// preflight compiles code-b's launch, so the fixture provides a model file and
// a stub engine binary; the seamed start step never runs either. Returns the
// env restore for the llama.cpp paths it sets.
function seedOwnerSwitch(): () => void {
  const workloadsDir = process.env["LLAMACTL_WORKLOADS_DIR"];
  if (workloadsDir === undefined) throw new Error("fixture workloads dir unset");
  const root = dirname(workloadsDir);
  const values = {
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMA_CPP_CACHE: join(root, "cache"),
    LLAMA_CPP_LOGS: join(root, "logs"),
    LLAMA_CPP_USE_TUNED_ARGS: "false",
    LLAMACTL_UNIFIED_PROXY: "0",
  };
  const previous = Object.keys(values).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  mkdirSync(values.LLAMA_CPP_MODELS, { recursive: true });
  writeFileSync(join(values.LLAMA_CPP_MODELS, "code-b.gguf"), "synthetic model");
  const binary = join(root, "llama-server");
  writeFileSync(binary, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  noderunStore.saveNodeRun(
    noderunStore.parseNodeRun(`
apiVersion: llamactl/v1
kind: NodeRun
metadata: { name: ${NODE} }
spec: { node: ${NODE}, budget: { memoryGiB: 24 } }
`),
    workloadsDir,
  );
  workloadStore.saveWorkload(
    workloadStore.parseWorkload(`
apiVersion: llamactl/v1
kind: ModelRun
metadata:
  name: code-b
  annotations: { llamactl.io/residency-profiles: code }
spec:
  node: ${NODE}
  enabled: true
  target: { kind: rel, value: code-b.gguf }
  binary: ${binary}
  endpoint: { host: 127.0.0.1, port: 1 }
  resources: { expectedMemoryGiB: 12 }
status: { phase: Stopped, lastTransitionTime: "2026-01-01T00:00:00.000Z" }
`),
    workloadsDir,
  );
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  };
}

function nonterminalOperationId(): string {
  const storePath = process.env["LLAMACTL_RESIDENCY_STORE"];
  if (storePath === undefined) throw new Error("fixture residency store unset");
  const store = openResidencyOperationStore({ path: storePath });
  try {
    return store.listNonterminal()[0]?.operationId ?? "";
  } finally {
    store.close();
  }
}

test(
  "MC10: a managed cancel of an owned in-flight switch is not an error",
  async () => {
    await withOwnerFixture(async ({ client }) => {
      const restoreSeed = seedOwnerSwitch();
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      __setResidencyApplyProfileStepsForTests({
        stop: () => Promise.resolve({ ok: true }),
        start: async () => {
          entered.resolve(undefined);
          await release.promise;
          return { ok: true };
        },
      });
      const applyP = client.callTool({
        name: "llamactl.residency.applyProfile",
        arguments: { node: NODE, to: "code", managed: true, dryRun: false, confirm: true },
      });
      try {
        await Promise.race([
          entered.promise,
          applyP.then((early) => {
            throw new Error(`switch settled before its start step: ${textOf(early)}`);
          }),
        ]);
        const operationId = nonterminalOperationId();
        expect(operationId).not.toBe("");

        const preview = await client.callTool({
          name: TOOL,
          arguments: { operationId, dryRun: true, managed: true, node: NODE },
        });
        expect(preview.isError).not.toBe(true);
        expect(resultOf(preview)).toMatchObject({
          ok: true,
          dryRun: true,
          outcome: "would-request-cancel",
          operationId,
        });

        const wet = await client.callTool({
          name: TOOL,
          arguments: { operationId, confirm: true, managed: true, node: NODE },
        });
        expect(wet.isError).not.toBe(true);
        expect(resultOf(wet)).toMatchObject({
          ok: true,
          outcome: "cancel-requested",
          operationId,
        });
      } finally {
        release.resolve(undefined);
        await applyP.catch(() => undefined);
        __setResidencyApplyProfileStepsForTests(null);
        restoreSeed();
      }
    });
  },
  TEST_TIMEOUT_MS,
);
