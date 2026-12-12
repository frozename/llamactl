// Part of #518: MCP workload.apply dry-run flags experimental and degraded rels
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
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

async function applyDryRun(yaml: string): Promise<Record<string, unknown>> {
  const { client, server } = await connected();
  try {
    const result = await client.callTool({
      name: "llamactl.workload.apply",
      arguments: { yaml, dryRun: true },
    });
    return JSON.parse(textOf(result)) as Record<string, unknown>;
  } finally {
    await server.close();
    await client.close();
  }
}

function modelRunYaml(name: string, value: string, targetKind = "rel"): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelRun",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    "  node: local",
    "  target:",
    `    kind: ${targetKind}`,
    `    value: ${value}`,
    "",
  ].join("\n");
}

function modelHostYaml(name: string, ...rels: readonly string[]): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelHost",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    "  node: local",
    "  hostedModels:",
    ...rels.map((rel) => `    - rel: ${rel}`),
    "",
  ].join("\n");
}

function qualificationLine(rel: string, stage: string): string {
  return [rel, "pin", stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(runtimeDir, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

function wouldOf(parsed: Record<string, unknown>): Record<string, unknown> {
  return parsed["would"] as Record<string, unknown>;
}

function expectNoQualificationStage(would: Record<string, unknown>): void {
  expect(Object.hasOwn(would, "qualificationStage")).toBe(false);
}

describe("llamactl.workload.apply dry-run qualificationStage", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("A1: flags a ModelRun targeting the builtin experimental rel", async () => {
    const parsed = await applyDryRun(modelRunYaml("wl-exp", EXP_REL));

    expect(parsed).toEqual({
      dryRun: true,
      would: {
        kind: "ModelRun",
        name: "wl-exp",
        node: "local",
        qualificationStage: "experimental",
      },
      message: "would apply ModelRun wl-exp on node local",
    });
  });

  test("A2: flags a ModelHost whose first hosted rel is pinned degraded", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);

    const parsed = await applyDryRun(modelHostYaml("host-deg", "acme/deg.gguf"));

    expect(wouldOf(parsed)).toEqual({
      kind: "ModelHost",
      name: "host-deg",
      node: "local",
      qualificationStage: "degraded",
    });
  });

  test("A2b: a ModelHost is judged by its FIRST hosted rel, matching workload.list", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);

    const firstDegraded = await applyDryRun(
      modelHostYaml("host-first-deg", "acme/deg.gguf", "acme/plain.gguf"),
    );
    const secondDegraded = await applyDryRun(
      modelHostYaml("host-second-deg", "acme/plain.gguf", "acme/deg.gguf"),
    );

    expect(wouldOf(firstDegraded)).toEqual({
      kind: "ModelHost",
      name: "host-first-deg",
      node: "local",
      qualificationStage: "degraded",
    });
    expect(wouldOf(secondDegraded)).toEqual({
      kind: "ModelHost",
      name: "host-second-deg",
      node: "local",
    });
    expectNoQualificationStage(wouldOf(secondDegraded));
  });

  test("A3 guard: a validated pin on an experimental catalog rel keeps the exact base shape", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "validated")]);

    const parsed = await applyDryRun(modelRunYaml("wl-validated", EXP_REL));
    const would = wouldOf(parsed);

    expect(would).toEqual({ kind: "ModelRun", name: "wl-validated", node: "local" });
    expectNoQualificationStage(would);
  });

  test("A4 guard: unflagged rels and alias targets keep the exact base shape", async () => {
    const plain = await applyDryRun(modelRunYaml("wl-plain", "acme/plain.gguf"));
    const alias = await applyDryRun(modelRunYaml("wl-alias", "fast", "alias"));

    expect(wouldOf(plain)).toEqual({ kind: "ModelRun", name: "wl-plain", node: "local" });
    expectNoQualificationStage(wouldOf(plain));
    expect(wouldOf(alias)).toEqual({ kind: "ModelRun", name: "wl-alias", node: "local" });
    expectNoQualificationStage(wouldOf(alias));
  });

  test("A5 guard: invalid manifests stay errors and a missing target stays unflagged", async () => {
    const invalid = await applyDryRun("kind: Nonsense\nfoo: bar");
    expect(invalid["ok"]).toBe(false);
    expect(String(invalid["error"])).toMatch(/invalid workload manifest/);

    const missingTarget = await applyDryRun(
      [
        "apiVersion: llamactl/v1",
        "kind: ModelRun",
        "metadata:",
        "  name: wl-no-target",
        "spec:",
        "  node: local",
        "",
      ].join("\n"),
    );

    expect(missingTarget).toEqual({
      dryRun: true,
      would: { kind: "ModelRun", name: "wl-no-target", node: "local" },
      message: "would apply ModelRun wl-no-target on node local",
    });
    expectNoQualificationStage(wouldOf(missingTarget));
  });

  test("A6: advertises qualificationStage in the tool description", async () => {
    const { client, server } = await connected();
    try {
      const list = await client.listTools();
      const tool = list.tools.find((candidate) => candidate.name === "llamactl.workload.apply");
      expect(tool?.description ?? "").toContain("qualificationStage");
      expect(tool?.description ?? "").toContain("#518");
    } finally {
      await server.close();
      await client.close();
    }
  });
});
