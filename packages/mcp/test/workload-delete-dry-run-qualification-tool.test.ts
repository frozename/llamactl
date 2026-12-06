// Part of #518: MCP workload.delete dry-run flags experimental and degraded rels
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { saveModelHost } from "../../remote/src/workload/modelhost-store.js";
import { saveWorkload } from "../../remote/src/workload/store.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";

let runtimeDir = "";
let auditDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-runtime-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-audit-"));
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

async function callDelete(name: string, dryRun: boolean): Promise<Record<string, unknown>> {
  const { client, server } = await connected();
  try {
    const result = await client.callTool({
      name: "llamactl.workload.delete",
      arguments: { name, dryRun },
    });
    return JSON.parse(textOf(result)) as Record<string, unknown>;
  } finally {
    await server.close();
    await client.close();
  }
}

function workloadsDir(): string {
  return join(runtimeDir, "workloads");
}

function saveModelRun(name: string, rel: string, port: number): void {
  saveWorkload(
    {
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name, labels: {}, annotations: {} },
      spec: {
        node: "local",
        enabled: true,
        target: { kind: "rel", value: rel },
        extraArgs: [],
        workers: [],
        restartPolicy: "Always",
        resources: { expectedMemoryGiB: 12 },
        endpoint: { host: "127.0.0.1", port },
        timeoutSeconds: 60,
        gateway: false,
        allowExternalBind: false,
      },
    },
    workloadsDir(),
  );
}

function saveModelHostWithRels(name: string, rels: readonly string[], port: number): void {
  saveModelHost(
    {
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name, labels: {} },
      spec: {
        engine: "omlx",
        node: "local",
        enabled: true,
        binary: "/usr/local/bin/omlx",
        endpoint: { host: "127.0.0.1", port },
        hostedModels: rels.map((rel) => ({ rel })),
        extraArgs: [],
        restartPolicy: "Always",
        timeoutSeconds: 60,
      },
    },
    workloadsDir(),
  );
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

function baseResult(
  name: string,
  kind: "ModelRun" | "ModelHost",
  rel: string,
): Record<string, unknown> {
  return {
    dryRun: true,
    found: true,
    kind,
    node: "local",
    rel,
    message: `would remove manifest ${name} (kind=${kind}, node=local, rel=${rel})`,
  };
}

function expectNoQualificationStage(result: Record<string, unknown>): void {
  expect(Object.hasOwn(result, "qualificationStage")).toBe(false);
}

describe("llamactl.workload.delete dry-run qualificationStage", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("X1: flags a ModelRun targeting the builtin experimental rel", async () => {
    saveModelRun("exp-run", EXP_REL, 8181);

    const parsed = await callDelete("exp-run", true);

    expect(parsed).toEqual({
      ...baseResult("exp-run", "ModelRun", EXP_REL),
      qualificationStage: "experimental",
    });
  });

  test("X2: flags a ModelHost whose first hosted rel is pinned degraded", async () => {
    saveModelHostWithRels("deg-host", ["acme/deg.gguf"], 8182);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const parsed = await callDelete("deg-host", true);

    expect(parsed).toEqual({
      ...baseResult("deg-host", "ModelHost", "acme/deg.gguf"),
      qualificationStage: "degraded",
    });
  });

  test("X3: flags a ModelRun whose rel applied experimental", async () => {
    saveModelRun("applied-run", "acme/applied.gguf", 8183);
    writeQualificationRows([qualificationLine("acme/applied.gguf", "applied", "experimental")]);

    const parsed = await callDelete("applied-run", true);

    expect(parsed).toEqual({
      ...baseResult("applied-run", "ModelRun", "acme/applied.gguf"),
      qualificationStage: "experimental",
    });
  });

  test("G1 guard: a production pin on an experimental catalog rel keeps the exact base shape", async () => {
    saveModelRun("production-exp-run", EXP_REL, 8184);
    writeQualificationRows([qualificationLine(EXP_REL, "pin", "production")]);

    const parsed = await callDelete("production-exp-run", true);

    expect(parsed).toEqual(baseResult("production-exp-run", "ModelRun", EXP_REL));
    expectNoQualificationStage(parsed);
  });

  test("G2 guard: an unmapped rel keeps the exact base shape", async () => {
    saveModelRun("plain-run", "acme/plain.gguf", 8185);

    const parsed = await callDelete("plain-run", true);

    expect(parsed).toEqual(baseResult("plain-run", "ModelRun", "acme/plain.gguf"));
    expectNoQualificationStage(parsed);
  });

  test("G3 guard: a missing manifest keeps the exact not-found shape", async () => {
    const parsed = await callDelete("ghost", true);

    expect(parsed).toEqual({
      dryRun: true,
      found: false,
      kind: null,
      node: null,
      rel: null,
      message: "no manifest named ghost",
    });
    expectNoQualificationStage(parsed);
  });

  test("G4 guard: the wet delete keeps qualificationStage out of the top-level result", async () => {
    saveModelRun("wet-exp-run", EXP_REL, 8186);

    const parsed = await callDelete("wet-exp-run", false);

    expect(parsed["ok"]).toBe(true);
    expect(parsed["removed"]).toBe(true);
    expectNoQualificationStage(parsed);
  });
});
