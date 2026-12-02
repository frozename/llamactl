// Part of #518: MCP server.status flags experimental and degraded running rels
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { server } from "@llamactl/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const PLAIN_REL = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";

let runtimeDir = "";
let auditDir = "";
type StatusSpy = ReturnType<typeof spyOn<typeof server, "serverStatus">>;

let statusSpy: StatusSpy | undefined;
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-runtime-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-audit-"));
  statusSpy = undefined;
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(runtimeDir, "preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(runtimeDir, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(runtimeDir, "curated-models.tsv"),
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
    LLAMACTL_WORKLOADS_DIR: join(runtimeDir, "workloads"),
    LLAMACTL_CONFIG: join(runtimeDir, "config"),
    LLAMACTL_MCP_PIPELINES_DIR: join(runtimeDir, "mcp-pipelines"),
  });
});

afterEach(() => {
  statusSpy?.mockRestore();
  statusSpy = undefined;
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

function connected(): Promise<{ client: Client; server: McpServer }> {
  const server = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  void server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  void client.connect(clientTransport);
  return Promise.resolve({ client, server });
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

function statusFor(rel: string | null): server.ServerStatus {
  return {
    state: "up",
    endpoint: "http://127.0.0.1:8080",
    advertisedEndpoint: "http://127.0.0.1:8080",
    pid: 4242,
    health: { httpCode: 200, reachable: true },
    listenerPid: 4242,
    foreign: false,
    rel,
    extraArgs: [],
    startedAt: "2026-01-02T03:04:05.000Z",
    host: "127.0.0.1",
    port: 8080,
    binary: "/opt/llama.cpp/llama-server",
    tunedProfile: "m4pro",
  };
}

function mockServerStatus(rel: string | null): StatusSpy {
  return spyOn(server, "serverStatus").mockImplementation(() => Promise.resolve(statusFor(rel)));
}

async function callStatus(): Promise<Record<string, unknown>> {
  const { client, server: mcpServer } = await connected();
  try {
    const result = await client.callTool({
      name: "llamactl.server.status",
      arguments: { workload: "w1" },
    });
    return JSON.parse(textOf(result)) as Record<string, unknown>;
  } finally {
    await mcpServer.close();
    await client.close();
  }
}

function qualificationLine(
  rel: string,
  action: "pin" | "freeze" | "applied",
  stage: string,
): string {
  return [rel, action, stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(runtimeDir, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

function expectNoQualificationStage(parsed: Record<string, unknown>): void {
  expect(Object.hasOwn(parsed, "qualificationStage")).toBe(false);
}

describe("llamactl.server.status qualificationStage", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("S1: flags the builtin experimental catalog stage without an override file", async () => {
    const spy = mockServerStatus(EXP_REL);
    statusSpy = spy;

    const parsed = await callStatus();

    expect(parsed).toEqual({ ...statusFor(EXP_REL), qualificationStage: "experimental" });
    expect(spy.mock.calls[0]?.[0]).toEqual({ name: "w1" });
  });

  test("S2: flags an override-degraded running rel as degraded", async () => {
    const rel = "acme/deg.gguf";
    writeQualificationRows([qualificationLine(rel, "pin", "degraded")]);
    const spy = mockServerStatus(rel);
    statusSpy = spy;

    const parsed = await callStatus();

    expect(parsed).toEqual({ ...statusFor(rel), qualificationStage: "degraded" });
    expect(spy.mock.calls[0]?.[0]).toEqual({ name: "w1" });
  });

  test("S3 guard: a validated pin on the experimental rel keeps the exact base shape", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "pin", "validated")]);
    statusSpy = mockServerStatus(EXP_REL);

    const parsed = await callStatus();

    expect(parsed).toEqual({ ...statusFor(EXP_REL) });
    expectNoQualificationStage(parsed);
  });

  test("S4 guard: null and unflagged rels keep the exact base shape", async () => {
    for (const rel of [null, PLAIN_REL] as const) {
      statusSpy?.mockRestore();
      statusSpy = mockServerStatus(rel);

      const parsed = await callStatus();

      expect(parsed).toEqual({ ...statusFor(rel) });
      expectNoQualificationStage(parsed);
    }
  });

  test("S5: advertises qualificationStage and #518 in the tool description", async () => {
    const { client, server: mcpServer } = await connected();
    const list = await client.listTools();
    await mcpServer.close();
    await client.close();

    const tool = list.tools.find((candidate) => candidate.name === "llamactl.server.status");
    expect(tool?.description ?? "").toContain("qualificationStage");
    expect(tool?.description ?? "").toContain("#518");
  });
});
