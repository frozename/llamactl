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
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-composite-inert-knob-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-composite-inert-knob-audit-"));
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

const inert = (name: string, gib: number, ratio: number): string =>
  `NodeRun '${name}' sets spec.budget.memoryGiB ${String(gib)} and spec.residency.safetyMarginRatio ${String(ratio)}: the explicit budget overrides the computed one, so admission and the residency planner never apply safetyMarginRatio; drop spec.residency.safetyMarginRatio or spec.budget.memoryGiB`;

describe("llamactl.composite.apply dry-run inert-knob warnings", () => {
  test("I1: previews the selected NodeRun's inert ratio without changing order", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu1", { memoryGiB: 24, ratio: 0.6 });
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }]));

    expect(Object.keys(parsed).sort()).toEqual([
      "dryRun",
      "impliedEdges",
      "inertKnobWarnings",
      "manifest",
      "order",
    ]);
    expect(parsed["inertKnobWarnings"]).toEqual([inert("gpu1", 24, 0.6)]);
    expect(parsed["order"]).toHaveLength(1);
  });

  test("I2: sorts inert-knob warnings by NodeRun metadata.name", async () => {
    writeNodeRun("zeta", "zeta", "zeta", { memoryGiB: 8, ratio: 0.5 });
    writeNodeRun("alpha", "alpha", "alpha", { memoryGiB: 16, ratio: 0.6 });
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "zeta" }, { node: "alpha" }]));

    expect(parsed["inertKnobWarnings"]).toEqual([inert("alpha", 16, 0.6), inert("zeta", 8, 0.5)]);
  });

  test("I3: inert-knob warnings serialize after knob-scope warnings", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu1", { memoryGiB: 24, ratio: 0.6 });
    writeNodeRun("gpu1-tuning", "gpu1-tuning", "gpu1", { ratio: 0.6 });
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }]));
    const keys = Object.keys(parsed);

    expect(keys).toContain("knobScopeWarnings");
    expect(keys).toContain("inertKnobWarnings");
    expect(keys.indexOf("knobScopeWarnings")).toBeLessThan(keys.indexOf("inertKnobWarnings"));
    expect(parsed["knobScopeWarnings"]).toEqual([expect.stringContaining("NodeRun 'gpu1-tuning'")]);
    expect(parsed["inertKnobWarnings"]).toEqual([inert("gpu1", 24, 0.6)]);
  });

  test("I4: the tool description advertises inertKnobWarnings and its shared projection", async () => {
    const { client, server } = await connected();
    try {
      const list = await client.listTools();
      const tool = list.tools.find((candidate) => candidate.name === "llamactl.composite.apply");

      expect(tool?.description ?? "").toContain("inertKnobWarnings");
      expect(tool?.description ?? "").toContain("nodeRunInertKnobWarnings");
    } finally {
      await server.close();
      await client.close();
    }
  });

  test("G1: disabled, gateway, and auto workloads omit inertKnobWarnings", async () => {
    for (const node of ["gpu1", "gpu2", "gpu3", "auto"]) {
      writeNodeRun(node, node, node, { memoryGiB: 24, ratio: 0.6 });
    }
    const parsed = await applyCompositeDryRun(
      compositeYaml([
        { node: "gpu1", enabled: false },
        { node: "gpu2", gateway: true },
        { node: "auto" },
      ]),
    );

    expect(Object.hasOwn(parsed, "inertKnobWarnings")).toBe(false);
  });

  test("G2: budget-only and ratio-only NodeRuns omit inertKnobWarnings", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu1", { memoryGiB: 24 });
    expect(
      Object.hasOwn(
        await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }])),
        "inertKnobWarnings",
      ),
    ).toBe(false);

    writeNodeRun("gpu1", "gpu1", "gpu1", { ratio: 0.6 });
    expect(
      Object.hasOwn(
        await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }])),
        "inertKnobWarnings",
      ),
    ).toBe(false);
  });

  test("G3: a NodeRun matched only through spec.node is never selected for inert warnings", async () => {
    writeNodeRun("gpu1-tuning", "gpu1-tuning", "gpu1", { memoryGiB: 24, ratio: 0.6 });
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }]));

    expect(parsed["knobScopeWarnings"]).toEqual([expect.stringContaining("NodeRun 'gpu1-tuning'")]);
    expect(Object.hasOwn(parsed, "inertKnobWarnings")).toBe(false);
  });

  test("G4: an unreadable NodeRun store degrades to no inert-knob warnings", async () => {
    writeNodeRun("gpu1-tuning", "gpu1-tuning", "gpu1", { ratio: 0.6 });
    const notADir = join(runtimeDir, "workloads-file");
    writeFileSync(notADir, "not a directory\n", "utf8");
    process.env["LLAMACTL_WORKLOADS_DIR"] = notADir;
    const parsed = await applyCompositeDryRun(compositeYaml([{ node: "gpu1" }]));

    expect(parsed["dryRun"]).toBe(true);
    expect(parsed["order"]).toHaveLength(1);
    expect(Object.hasOwn(parsed, "inertKnobWarnings")).toBe(false);
  });
});
