// Part of #518: MCP composite.list flags experimental and degraded workload rels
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

type CompositeEntry = Record<string, unknown>;

interface CompositeListResult {
  count: number;
  composites: CompositeEntry[];
}

let runtimeDir = "";
let auditDir = "";
let workloadsDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-composite-list-qualification-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-composite-list-qualification-audit-"));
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

function qualificationLine(rel: string, stage: string): string {
  return [rel, "pin", stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(runtimeDir, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

function compositeYaml(
  name: string,
  workloads: readonly { node: string; kind?: "rel" | "alias"; value: string }[],
): string {
  const lines = [
    "apiVersion: llamactl/v1",
    "kind: Composite",
    "metadata:",
    `  name: ${name}`,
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

function compositesDir(): string {
  return join(runtimeDir, "composites");
}

function storeComposite(name: string, yaml: string): void {
  mkdirSync(compositesDir(), { recursive: true });
  writeFileSync(join(compositesDir(), `${name}.yaml`), yaml, "utf8");
}

async function listComposites(): Promise<CompositeListResult> {
  const { client, server } = await connected();
  try {
    const result = await client.callTool({
      name: "llamactl.composite.list",
      arguments: {},
    });
    return JSON.parse(textOf(result)) as CompositeListResult;
  } finally {
    await server.close();
    await client.close();
  }
}

async function getComposite(name: string): Promise<CompositeEntry | null> {
  const { client, server } = await connected();
  try {
    const result = await client.callTool({
      name: "llamactl.composite.get",
      arguments: { name },
    });
    return JSON.parse(textOf(result)) as CompositeEntry | null;
  } finally {
    await server.close();
    await client.close();
  }
}

function compositeName(composite: CompositeEntry | undefined): string | undefined {
  return (composite?.["metadata"] as { name?: string } | undefined)?.name;
}

function presentComposite(parsed: CompositeEntry | null): CompositeEntry {
  expect(parsed).not.toBeNull();
  return parsed!;
}

describe("llamactl.composite.list workload qualification stages", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("R1: flags a workload targeting the builtin experimental rel", async () => {
    storeComposite("stack", compositeYaml("stack", [{ node: "gpu1", value: EXP_REL }]));

    const parsed = await listComposites();

    expect(parsed.count).toBe(1);
    expect(parsed.composites[0]?.["workloadQualificationStages"]).toEqual([
      { name: "gpu1", rel: EXP_REL, qualificationStage: "experimental" },
    ]);
    expect(parsed.composites[0]?.["kind"]).toBe("Composite");
    expect(compositeName(parsed.composites[0])).toBe("stack");
  });

  test("R2: flags a workload whose rel is pinned degraded", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    storeComposite("stack", compositeYaml("stack", [{ node: "gpu2", value: "acme/deg.gguf" }]));

    const parsed = await listComposites();

    expect(parsed.composites[0]?.["workloadQualificationStages"]).toEqual([
      { name: "gpu2", rel: "acme/deg.gguf", qualificationStage: "degraded" },
    ]);
  });

  test("R3: a degraded pin wins over the builtin experimental stage", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "degraded")]);
    storeComposite("stack", compositeYaml("stack", [{ node: "gpu1", value: EXP_REL }]));

    const parsed = await listComposites();

    expect(parsed.composites[0]?.["workloadQualificationStages"]).toEqual([
      { name: "gpu1", rel: EXP_REL, qualificationStage: "degraded" },
    ]);
  });

  test("R4: lists only flagged rel rows per composite in manifest order", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    storeComposite("beta", compositeYaml("beta", [{ node: "gpu1", value: "acme/plain.gguf" }]));
    storeComposite(
      "alpha",
      compositeYaml("alpha", [
        { node: "gpu1", value: EXP_REL },
        { node: "gpu2", kind: "alias", value: "fast" },
        { node: "gpu3", value: "acme/plain.gguf" },
        { node: "gpu4", value: "acme/deg.gguf" },
      ]),
    );

    const parsed = await listComposites();

    expect(parsed.count).toBe(2);
    expect(parsed.composites.map((composite) => compositeName(composite))).toEqual([
      "alpha",
      "beta",
    ]);
    const alpha = parsed.composites[0];
    const beta = parsed.composites[1];
    expect(alpha?.["workloadQualificationStages"]).toEqual([
      { name: "gpu1", rel: EXP_REL, qualificationStage: "experimental" },
      { name: "gpu4", rel: "acme/deg.gguf", qualificationStage: "degraded" },
    ]);
    expect(beta !== undefined && "workloadQualificationStages" in beta).toBe(false);
  });

  test("R6: flags every flagged composite, not just the first listed", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "degraded")]);
    storeComposite("alpha", compositeYaml("alpha", [{ node: "gpu1", value: EXP_REL }]));
    storeComposite("beta", compositeYaml("beta", [{ node: "gpu2", value: "acme/deg.gguf" }]));

    const parsed = await listComposites();

    expect(parsed.count).toBe(2);
    expect(parsed.composites.map((composite) => compositeName(composite))).toEqual([
      "alpha",
      "beta",
    ]);
    expect(parsed.composites[0]?.["workloadQualificationStages"]).toEqual([
      { name: "gpu1", rel: EXP_REL, qualificationStage: "experimental" },
    ]);
    expect(parsed.composites[1]?.["workloadQualificationStages"]).toEqual([
      { name: "gpu2", rel: "acme/deg.gguf", qualificationStage: "degraded" },
    ]);
  });

  test("R7: flags a rel workload that follows an alias workload", async () => {
    storeComposite(
      "stack",
      compositeYaml("stack", [
        { node: "gpu1", kind: "alias", value: "fast" },
        { node: "gpu2", value: EXP_REL },
      ]),
    );

    const parsed = await listComposites();

    expect(parsed.count).toBe(1);
    expect(parsed.composites[0]?.["workloadQualificationStages"]).toEqual([
      { name: "gpu2", rel: EXP_REL, qualificationStage: "experimental" },
    ]);
  });

  test("R5: advertises workloadQualificationStages in the tool description", async () => {
    const { client, server } = await connected();
    try {
      const list = await client.listTools();
      const tool = list.tools.find((candidate) => candidate.name === "llamactl.composite.list");
      expect(tool).toBeDefined();
      expect(tool?.description ?? "").toContain("`workloadQualificationStages`");
    } finally {
      await server.close();
      await client.close();
    }
  });

  test("G1: an unflagged composite is unchanged from composite.get", async () => {
    storeComposite(
      "stack",
      compositeYaml("stack", [
        { node: "gpu1", value: "acme/plain.gguf" },
        { node: "gpu2", kind: "alias", value: "fast" },
      ]),
    );

    const parsed = await listComposites();
    const entry = parsed.composites[0];

    expect(entry !== undefined && "workloadQualificationStages" in entry).toBe(false);
    expect(presentComposite(entry ?? null)).toEqual(presentComposite(await getComposite("stack")));
  });

  test("G2: no composites dir returns an empty result", async () => {
    expect(await listComposites()).toEqual({ count: 0, composites: [] });
  });

  test("G3: malformed and non-Composite yaml files are skipped", async () => {
    storeComposite("valid", compositeYaml("valid", [{ node: "gpu1", value: "acme/plain.gguf" }]));
    writeFileSync(join(compositesDir(), "malformed.yaml"), "not: [valid: yaml\n", "utf8");
    writeFileSync(
      join(compositesDir(), "modelrun.yaml"),
      [
        "apiVersion: llamactl/v1",
        "kind: ModelRun",
        "metadata:",
        "  name: not-a-composite",
        "spec:",
        "  target:",
        "    kind: rel",
        "    value: acme/plain.gguf",
        "",
      ].join("\n"),
      "utf8",
    );

    const parsed = await listComposites();

    expect(parsed.count).toBe(1);
    expect(parsed.composites).toHaveLength(1);
    expect(compositeName(parsed.composites[0])).toBe("valid");
  });
});
