// Part of #518: MCP composite.destroy dry run flags experimental and degraded workload rels
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";

let runtimeDir = "";
let auditDir = "";
let workloadsDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-composite-destroy-qualification-"));
  auditDir = join(runtimeDir, "audit");
  workloadsDir = join(runtimeDir, "workloads");
  mkdirSync(auditDir, { recursive: true });
  mkdirSync(workloadsDir, { recursive: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(runtimeDir, "preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(runtimeDir, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(runtimeDir, "curated-models.tsv"),
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
    LLAMACTL_CONFIG: join(runtimeDir, "config"),
    LLAMACTL_COMPOSITES_DIR: join(runtimeDir, "composites"),
    LLAMACTL_EMBERSYNTH_CONFIG: join(runtimeDir, "embersynth.yaml"),
    LLAMACTL_MCP_PIPELINES_DIR: join(runtimeDir, "mcp-pipelines"),
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
  });
});

afterEach(() => {
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

async function connected(): Promise<{ client: Client; server: McpServer }> {
  const server = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client, server };
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

function qualificationLine(rel: string, stage: string): string {
  return [rel, "pin", stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(runtimeDir, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

function compositeYaml(
  workloads: readonly { node: string; kind?: "rel" | "alias"; value: string }[],
): string {
  const lines = [
    "apiVersion: llamactl/v1",
    "kind: Composite",
    "metadata:",
    "  name: stack",
    "spec:",
    "  workloads:",
  ];
  for (const workload of workloads) {
    lines.push(
      `    - node: ${workload.node}`,
      "      target:",
      `        kind: ${workload.kind ?? "rel"}`,
      `        value: ${workload.value}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function storeComposite(yaml: string): void {
  mkdirSync(join(runtimeDir, "composites"), { recursive: true });
  writeFileSync(join(runtimeDir, "composites", "stack.yaml"), yaml, "utf8");
}

async function destroyDryRun(name: string): Promise<{
  isError: boolean;
  text: string;
  parsed: Record<string, unknown> | undefined;
}> {
  const { client, server } = await connected();
  try {
    const result = await client.callTool({
      name: "llamactl.composite.destroy",
      arguments: { name, dryRun: true },
    });
    const isError = (result as { isError?: boolean }).isError === true;
    const text = textOf(result);
    return {
      isError,
      text,
      parsed: isError ? undefined : (JSON.parse(text) as Record<string, unknown>),
    };
  } finally {
    await server.close();
    await client.close();
  }
}

function presentPayload(parsed: Record<string, unknown> | undefined): Record<string, unknown> {
  expect(parsed).toBeDefined();
  return parsed!;
}

describe("llamactl.composite.destroy dry-run workload qualification stages", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("R1: flags a workload targeting the builtin experimental rel", async () => {
    storeComposite(compositeYaml([{ node: "gpu1", value: EXP_REL }]));

    const { parsed } = await destroyDryRun("stack");
    const payload = presentPayload(parsed);

    expect(payload["workloadQualificationStages"]).toEqual([
      { name: "gpu1", rel: EXP_REL, qualificationStage: "experimental" },
    ]);
    expect(payload["dryRun"]).toBe(true);
    expect(payload["name"]).toBe("stack");
    expect(Array.isArray(payload["wouldRemove"])).toBe(true);
  });

  test("R2: flags a workload whose rel is pinned degraded", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    storeComposite(compositeYaml([{ node: "gpu2", value: "acme/deg.gguf" }]));

    const { parsed } = await destroyDryRun("stack");

    expect(presentPayload(parsed)["workloadQualificationStages"]).toEqual([
      { name: "gpu2", rel: "acme/deg.gguf", qualificationStage: "degraded" },
    ]);
  });

  test("R3: a degraded pin wins over the builtin experimental stage", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "degraded")]);
    storeComposite(compositeYaml([{ node: "gpu1", value: EXP_REL }]));

    const { parsed } = await destroyDryRun("stack");

    expect(presentPayload(parsed)["workloadQualificationStages"]).toEqual([
      { name: "gpu1", rel: EXP_REL, qualificationStage: "degraded" },
    ]);
  });

  test("R4: lists only flagged rel rows in manifest order", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    storeComposite(
      compositeYaml([
        { node: "n1", value: "acme/plain.gguf" },
        { node: "n2", value: EXP_REL },
        { node: "n3", kind: "alias", value: EXP_REL },
        { node: "n4", value: "acme/deg.gguf" },
      ]),
    );

    const { parsed } = await destroyDryRun("stack");

    expect(presentPayload(parsed)["workloadQualificationStages"]).toEqual([
      { name: "n2", rel: EXP_REL, qualificationStage: "experimental" },
      { name: "n4", rel: "acme/deg.gguf", qualificationStage: "degraded" },
    ]);
  });

  test("R5: advertises workloadQualificationStages in the tool description", async () => {
    const { client, server } = await connected();
    try {
      const list = await client.listTools();
      const tool = list.tools.find((candidate) => candidate.name === "llamactl.composite.destroy");
      expect(tool).toBeDefined();
      expect(tool?.description ?? "").toContain("workloadQualificationStages");
    } finally {
      await server.close();
      await client.close();
    }
  });

  test("G1: an unstaged rel keeps the exact base shape", async () => {
    storeComposite(compositeYaml([{ node: "n1", value: "acme/plain.gguf" }]));

    const { parsed } = await destroyDryRun("stack");

    expect(Object.keys(presentPayload(parsed)).sort()).toEqual([
      "dryRun",
      "name",
      "wouldPurgeVolumes",
      "wouldRemove",
    ]);
  });

  test("G2: a flagged dry run leaves the composite YAML on disk", async () => {
    storeComposite(compositeYaml([{ node: "gpu1", value: EXP_REL }]));

    await destroyDryRun("stack");

    expect(existsSync(join(runtimeDir, "composites", "stack.yaml"))).toBe(true);
  });

  test("G3: a missing composite keeps the base not-found failure", async () => {
    const { isError, text, parsed } = await destroyDryRun("missing");

    expect(isError).toBe(true);
    expect(text).toContain("not found");
    expect(text).not.toContain("workloadQualificationStages");
    expect(parsed).toBeUndefined();
  });
});
