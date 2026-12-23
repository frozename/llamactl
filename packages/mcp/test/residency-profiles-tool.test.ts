// #284 (DF-11): `llamactl.residency.profiles` MCP tool — RED tests pinning
// the read-only projection of residencyProfiles. At the pinned base the tool
// is not registered, so each behavioral case fails by assertion on the
// listTools probe before callTool is reached.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  CompatibilityCallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { setSessionRefcountRegistry } from "@llamactl/core/residency/sessions";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { router } from "../../remote/src/router.js";
import {
  type ModelHostManifest,
  ModelHostManifestSchema,
} from "../../remote/src/workload/modelhost-schema.js";
import { saveModelHost } from "../../remote/src/workload/modelhost-store.js";
import { type ModelRun, ModelRunSchema } from "../../remote/src/workload/schema.js";
import { saveWorkload } from "../../remote/src/workload/store.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.profiles";
const NODE = "local";
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
const PROTECTED_ANNOTATION = "llamactl.io/residency-protected";

const originalEnv = { ...process.env };
let root = "";
let workloadsDir = "";
let storePath = "";

interface RunManifestOptions {
  node?: string;
  enabled?: boolean;
  profiles?: string;
  protected?: boolean;
}

interface HostManifestOptions {
  node?: string;
  profiles?: string;
  protected?: boolean;
}

function annotationsFor(options: {
  profiles?: string;
  protected?: boolean;
}): { annotations: Record<string, string> } | Record<string, never> {
  const annotations: Record<string, string> = {};
  if (options.profiles !== undefined) annotations[PROFILES_ANNOTATION] = options.profiles;
  if (options.protected === true) annotations[PROTECTED_ANNOTATION] = "true";
  return Object.keys(annotations).length === 0 ? {} : { annotations };
}

function runManifest(name: string, options: RunManifestOptions = {}): ModelRun {
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      ...annotationsFor(options),
    },
    spec: {
      node: options.node ?? NODE,
      enabled: options.enabled ?? true,
      target: { kind: "rel", value: "org/repo/run.gguf" },
    },
  });
}

function hostManifest(name: string, options: HostManifestOptions = {}): ModelHostManifest {
  return ModelHostManifestSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: {
      name,
      ...annotationsFor(options),
    },
    spec: {
      engine: "omlx",
      node: options.node ?? NODE,
      binary: "/x/engine",
      endpoint: { host: "127.0.0.1", port: 8100 },
      hostedModels: [{ rel: "org/repo/m.gguf" }],
    },
  });
}

function seedModelHost(): void {
  saveModelHost(hostManifest("mh"), workloadsDir);
}

function seedFixture(): void {
  saveWorkload(runManifest("chat-a", { profiles: "chat" }), workloadsDir);
  saveWorkload(runManifest("code-b", { profiles: "code,chat", protected: true }), workloadsDir);
  saveWorkload(runManifest("dis-c", { profiles: "code", enabled: false }), workloadsDir);
  seedModelHost();
  saveWorkload(runManifest("off-1", { node: "other", profiles: "chat" }), workloadsDir);
}

const EXPECTED_LOCAL_READOUT = {
  node: NODE,
  optedIn: true,
  profiles: [
    {
      profile: "chat",
      workloads: [
        { workload: "chat-a", kind: "ModelRun", protected: false, disabled: false },
        { workload: "code-b", kind: "ModelRun", protected: true, disabled: false },
      ],
    },
    {
      profile: "code",
      workloads: [
        { workload: "code-b", kind: "ModelRun", protected: true, disabled: false },
        { workload: "dis-c", kind: "ModelRun", protected: false, disabled: true },
      ],
    },
  ],
  pinned: [{ workload: "mh", kind: "ModelHost" }],
  duplicateIds: [],
};

beforeEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  root = mkdtempSync(join(tmpdir(), "llamactl-mcp-residency-profiles-"));
  workloadsDir = join(root, "workloads");
  storePath = join(root, "residency", "operations.sqlite");
  mkdirSync(workloadsDir, { recursive: true });
  mkdirSync(join(root, "models"), { recursive: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: join(root, "dev"),
    LOCAL_AI_RUNTIME_DIR: join(root, "runtime"),
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(root, "preset-overrides.tsv"),
    LLAMACTL_MCP_AUDIT_DIR: join(root, "mcp-audit"),
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMACTL_EMBERSYNTH_CONFIG: join(root, "embersynth.yaml"),
    LLAMACTL_CONFIG: join(root, "config"),
    LLAMACTL_MCP_PIPELINES_DIR: join(root, "mcp-pipelines"),
    LLAMACTL_RESIDENCY_STORE: storePath,
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMACTL_NODE_NAME: NODE,
  });
});

afterEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

async function connected(): Promise<{ client: Client; server: McpServer }> {
  const server = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client, server };
}

async function toolNames(client: Client): Promise<string[]> {
  const list = await client.listTools();
  return list.tools.map((tool) => tool.name);
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

type GuardedToolResult =
  | CallToolResult
  | CompatibilityCallToolResult
  | { isError: boolean; content: { type: string; text: string }[] };

function guardedCallTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<GuardedToolResult> {
  return client.callTool({ name, arguments: args }).then(
    (result) => result,
    (err: unknown) => ({ isError: true, content: [{ type: "text", text: String(err) }] }),
  );
}

async function callProfiles(
  client: Client,
  args: Record<string, unknown>,
): Promise<GuardedToolResult> {
  expect(await toolNames(client)).toContain(TOOL);
  return await guardedCallTool(client, TOOL, args);
}

describe("llamactl.residency.profiles MCP tool", () => {
  test("MP1 listing: advertised read-only with the required node input and optional managed", async () => {
    const { client } = await connected();
    const list = await client.listTools();
    expect(list.tools.map((tool) => tool.name)).toContain(TOOL);

    const tool = list.tools.find((candidate) => candidate.name === TOOL);
    expect(tool).toBeDefined();
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    const schema = (tool?.inputSchema ?? {}) as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(schema.properties ?? {})).toEqual(["node", "managed"]);
    expect(schema.required).toEqual(["node"]);
  });

  test("MP2 parity: returns the residencyProfiles readout for the node", async () => {
    seedFixture();
    const { client } = await connected();
    const result = await callProfiles(client, { node: NODE });

    expect(result.isError).not.toBe(true);
    const parsed = JSON.parse(textOf(result)) as unknown;
    const expected = await router.createCaller({}).residencyProfiles({ node: NODE });
    expect(parsed).toEqual(expected);
    expect(parsed).toEqual(EXPECTED_LOCAL_READOUT);
    expect(JSON.stringify(parsed)).not.toContain("off-1");
  });

  test("MP3 read-only: does not open the store or rewrite workload manifests", async () => {
    seedFixture();
    const before = readdirSync(workloadsDir).sort();
    const { client } = await connected();
    const result = await callProfiles(client, { node: NODE });

    expect(result.isError).not.toBe(true);
    expect(existsSync(storePath)).toBe(false);
    expect(readdirSync(workloadsDir).sort()).toEqual(before);
  });

  test("MP4 invalid node: an empty node is a tool error and opens no store", async () => {
    seedFixture();
    const { client } = await connected();
    const result = await callProfiles(client, { node: "" });

    expect(result.isError).toBe(true);
    expect(existsSync(storePath)).toBe(false);
  });

  test("MP5 pinned only: unannotated ModelHost means not opted in", async () => {
    seedModelHost();
    const { client } = await connected();
    const result = await callProfiles(client, { node: NODE });

    expect(result.isError).not.toBe(true);
    expect(JSON.parse(textOf(result))).toEqual({
      node: NODE,
      optedIn: false,
      profiles: [],
      pinned: [{ workload: "mh", kind: "ModelHost" }],
      duplicateIds: [],
    });
  });

  test("MP6 node routing: queries the requested node, not LLAMACTL_NODE_NAME", async () => {
    seedFixture();
    const { client } = await connected();
    const result = await callProfiles(client, { node: "other" });

    expect(result.isError).not.toBe(true);
    const parsed = JSON.parse(textOf(result)) as { node: string };
    expect(parsed).toEqual(await router.createCaller({}).residencyProfiles({ node: "other" }));
    expect(parsed.node).toBe("other");
    const text = JSON.stringify(parsed);
    expect(text).toContain("off-1");
    for (const local of ["chat-a", "code-b", "dis-c", "mh"]) {
      expect(text).not.toContain(local);
    }
  });
});
