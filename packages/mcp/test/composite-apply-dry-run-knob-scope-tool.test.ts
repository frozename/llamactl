import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

let runtimeDir = "";
let auditDir = "";
let workloadsDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-composite-knob-scope-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-composite-knob-scope-audit-"));
  workloadsDir = join(runtimeDir, "workloads");
  mkdirSync(workloadsDir, { recursive: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(runtimeDir, "preset-overrides.tsv"),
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

function writeNodeRun(
  file: string,
  name: string,
  node: string,
  opts: { memoryGiB?: number; ratio?: number } = {},
): void {
  const lines = [
    "apiVersion: llamactl/v1",
    "kind: NodeRun",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    `  node: ${node}`,
  ];
  if (opts.memoryGiB !== undefined) {
    lines.push("  budget:", `    memoryGiB: ${String(opts.memoryGiB)}`);
  }
  if (opts.ratio !== undefined) {
    lines.push("  residency:", `    safetyMarginRatio: ${String(opts.ratio)}`);
  }
  writeFileSync(join(workloadsDir, `${file}.yaml`), `${lines.join("\n")}\n`, "utf8");
}

function compositeYaml(
  workloads: { node: string; enabled?: boolean; gateway?: boolean }[],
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
      "        kind: rel",
      "        value: fake-org/fake-model.gguf",
    );
    if (workload.enabled !== undefined) lines.push(`      enabled: ${String(workload.enabled)}`);
    if (workload.gateway !== undefined) lines.push(`      gateway: ${String(workload.gateway)}`);
  }
  return `${lines.join("\n")}\n`;
}

describe("llamactl.composite.apply dry-run knob-scope warnings", () => {
  test("C1: reports a mis-scoped residency NodeRun for a counted workload node", async () => {
    writeNodeRun("gpu1-tuning", "gpu1-tuning", "gpu1", { ratio: 0.6 });
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }]));

    expect(Object.keys(parsed).sort()).toEqual([
      "dryRun",
      "impliedEdges",
      "knobScopeWarnings",
      "manifest",
      "order",
    ]);
    expect(parsed["dryRun"]).toBe(true);
    expect(parsed["order"]).toHaveLength(1);
    expect(parsed["knobScopeWarnings"]).toEqual([
      expect.stringContaining(
        "NodeRun 'gpu1-tuning' sets spec.residency but metadata.name 'gpu1-tuning' differs from spec.node 'gpu1'",
      ),
    ]);
  });

  test("C2: dedupes a NodeRun matched through both metadata.name and spec.node", async () => {
    writeNodeRun("gpu2", "gpu2", "gpu1", { memoryGiB: 8 });
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }, { node: "gpu2" }]));

    expect(parsed["knobScopeWarnings"]).toEqual([
      expect.stringContaining("NodeRun 'gpu2' sets spec.budget"),
    ]);
  });

  test("C3: sorts warnings by NodeRun metadata.name", async () => {
    writeNodeRun("zz-tuning", "zz-tuning", "gpu1", { memoryGiB: 8 });
    writeNodeRun("aa-tuning", "aa-tuning", "gpu2", { ratio: 0.6 });
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }, { node: "gpu2" }]));

    expect(parsed["knobScopeWarnings"]).toEqual([
      expect.stringContaining("NodeRun 'aa-tuning'"),
      expect.stringContaining("NodeRun 'zz-tuning'"),
    ]);
  });

  test("C4: only enabled non-gateway composite workloads count as warning scopes", async () => {
    writeNodeRun("m1-tuning", "m1-tuning", "gpu1", { ratio: 0.6 });
    writeNodeRun("m2-tuning", "m2-tuning", "gpu2", { ratio: 0.6 });
    writeNodeRun("m3-tuning", "m3-tuning", "gpu3", { ratio: 0.6 });
    const parsed = await applyCompositeDryRun(
      compositeYaml([
        { node: "gpu1", enabled: false },
        { node: "gpu2", gateway: true },
        { node: "gpu3" },
      ]),
    );

    expect(parsed["knobScopeWarnings"]).toEqual([expect.stringContaining("NodeRun 'm3-tuning'")]);
  });

  test("C5: correctly scoped and infra-only NodeRuns omit the warning key", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu1", { memoryGiB: 8 });
    writeNodeRun("gpu1-infra", "gpu1-infra", "gpu1");
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }]));

    expect(Object.hasOwn(parsed, "knobScopeWarnings")).toBe(false);
    expect(Object.keys(parsed).sort()).toEqual(["dryRun", "impliedEdges", "manifest", "order"]);
  });

  test("C6: matches a NodeRun by metadata.name alone", async () => {
    writeNodeRun("gpu2", "gpu2", "other", { memoryGiB: 8 });
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu2" }]));

    expect(parsed["knobScopeWarnings"]).toEqual([
      expect.stringContaining(
        "NodeRun 'gpu2' sets spec.budget but metadata.name 'gpu2' differs from spec.node 'other'",
      ),
    ]);
  });

  test("C7: an unreadable NodeRun store degrades to no warnings", async () => {
    writeNodeRun("gpu1-tuning", "gpu1-tuning", "gpu1", { ratio: 0.6 });
    const notADir = join(runtimeDir, "workloads-file");
    writeFileSync(notADir, "not a directory\n", "utf8");
    process.env["LLAMACTL_WORKLOADS_DIR"] = notADir;
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }]));

    expect(parsed["dryRun"]).toBe(true);
    expect(parsed["order"]).toHaveLength(1);
    expect(Object.keys(parsed).sort()).toEqual(["dryRun", "impliedEdges", "manifest", "order"]);
  });

  test("C8: node=auto workloads are not warning scopes", async () => {
    writeNodeRun("auto-tuning", "auto-tuning", "auto", { ratio: 0.6 });
    writeNodeRun("auto", "auto", "gpu9", { memoryGiB: 8 });
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "auto" }]));

    expect(parsed["dryRun"]).toBe(true);
    expect(Object.hasOwn(parsed, "knobScopeWarnings")).toBe(false);
  });
});
