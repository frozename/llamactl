// Part of #518: MCP composite.apply dry run flags experimental and degraded workload rels
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";

let runtimeDir = "";
let auditDir = "";
let workloadsDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-composite-qualification-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-composite-qualification-audit-"));
  workloadsDir = join(runtimeDir, "workloads");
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

async function applyCompositeDryRun(manifestYaml: string): Promise<Record<string, unknown>> {
  const { client, server } = await connected();
  try {
    const result = await client.callTool({
      name: "llamactl.composite.apply",
      arguments: { manifestYaml, dryRun: true },
    });
    return JSON.parse(textOf(result)) as Record<string, unknown>;
  } finally {
    await server.close();
    await client.close();
  }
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

describe("llamactl.composite.apply dry-run workload qualification stages", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("R1: flags a workload targeting the builtin experimental rel", async () => {
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1", value: EXP_REL }]));

    expect(parsed["workloadQualificationStages"]).toEqual([
      { name: "gpu1", rel: EXP_REL, qualificationStage: "experimental" },
    ]);
    expect(Object.keys(parsed).sort()).toEqual([
      "dryRun",
      "impliedEdges",
      "manifest",
      "order",
      "workloadQualificationStages",
    ]);
  });

  test("R2: flags a workload whose rel is pinned degraded", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);

    const parsed = await applyCompositeDryRun(
      compositeYaml([{ node: "gpu2", value: "acme/deg.gguf" }]),
    );

    expect(parsed["workloadQualificationStages"]).toEqual([
      { name: "gpu2", rel: "acme/deg.gguf", qualificationStage: "degraded" },
    ]);
  });

  test("R3: a degraded pin wins over the builtin experimental stage", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "degraded")]);

    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1", value: EXP_REL }]));

    expect(parsed["workloadQualificationStages"]).toEqual([
      { name: "gpu1", rel: EXP_REL, qualificationStage: "degraded" },
    ]);
  });

  test("R4: lists only flagged rows in manifest order", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);

    const parsed = await applyCompositeDryRun(
      compositeYaml([
        { node: "gpu3", value: "acme/deg.gguf" },
        { node: "gpu1", value: "fake-org/plain.gguf" },
        { node: "gpu2", value: EXP_REL },
      ]),
    );

    expect(parsed["workloadQualificationStages"]).toEqual([
      { name: "gpu3", rel: "acme/deg.gguf", qualificationStage: "degraded" },
      { name: "gpu2", rel: EXP_REL, qualificationStage: "experimental" },
    ]);
  });

  test("R5: advertises workloadQualificationStages in the tool description", async () => {
    const { client, server } = await connected();
    try {
      const list = await client.listTools();
      const tool = list.tools.find((candidate) => candidate.name === "llamactl.composite.apply");
      expect(tool?.description ?? "").toContain("workloadQualificationStages");
    } finally {
      await server.close();
      await client.close();
    }
  });

  test("G1: an unstaged rel keeps the exact base shape", async () => {
    const parsed = await applyCompositeDryRun(
      compositeYaml([{ node: "gpu1", value: "fake-org/plain.gguf" }]),
    );

    expect(Object.hasOwn(parsed, "workloadQualificationStages")).toBe(false);
    expect(Object.keys(parsed).sort()).toEqual(["dryRun", "impliedEdges", "manifest", "order"]);
  });

  test("G2: an alias target is not flagged", async () => {
    const parsed = await applyCompositeDryRun(
      compositeYaml([{ node: "gpu1", kind: "alias", value: EXP_REL }]),
    );

    expect(Object.hasOwn(parsed, "workloadQualificationStages")).toBe(false);
  });

  test("G2b: an alias target beside a rel workload is not flagged", async () => {
    const parsed = await applyCompositeDryRun(
      compositeYaml([
        { node: "gpu1", value: "fake-org/plain.gguf" },
        { node: "gpu2", kind: "alias", value: EXP_REL },
      ]),
    );

    expect(Object.hasOwn(parsed, "workloadQualificationStages")).toBe(false);
    expect(Object.keys(parsed).sort()).toEqual(["dryRun", "impliedEdges", "manifest", "order"]);
  });

  test("G3: validated and candidate pins are not flagged", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "validated")]);
    const validated = await applyCompositeDryRun(compositeYaml([{ node: "gpu1", value: EXP_REL }]));

    expect(Object.hasOwn(validated, "workloadQualificationStages")).toBe(false);

    writeQualificationRows([qualificationLine(EXP_REL, "candidate")]);
    const candidate = await applyCompositeDryRun(compositeYaml([{ node: "gpu1", value: EXP_REL }]));

    expect(Object.hasOwn(candidate, "workloadQualificationStages")).toBe(false);
  });

  test("G4: the preview order and implied edges stay unchanged", async () => {
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1", value: EXP_REL }]));

    expect(parsed["order"]).toEqual([{ kind: "workload", name: "gpu1" }]);
    expect(parsed["impliedEdges"]).toEqual([]);
    expect(parsed["dryRun"]).toBe(true);
  });
});
