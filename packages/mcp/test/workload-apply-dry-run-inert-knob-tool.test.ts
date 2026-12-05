// Part of #519: MCP workload.apply dry-run surfaces inert NodeRun knobs.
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
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-runtime-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-audit-"));
  workloadsDir = join(runtimeDir, "workloads");
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(runtimeDir, "preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(runtimeDir, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(runtimeDir, "curated-models.tsv"),
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMACTL_CONFIG: join(runtimeDir, "config"),
    LLAMACTL_MCP_PIPELINES_DIR: join(runtimeDir, "mcp-pipelines"),
  });
  mkdirSync(workloadsDir, { recursive: true });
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

function writeNodeRun(
  file: string,
  name: string,
  node: string,
  opts: { memoryGiB?: number; ratio?: number } = {},
): void {
  writeFileSync(
    join(workloadsDir, `${file}.yaml`),
    [
      "apiVersion: llamactl/v1",
      "kind: NodeRun",
      "metadata:",
      `  name: ${name}`,
      "spec:",
      `  node: ${node}`,
      ...(opts.memoryGiB !== undefined
        ? ["  budget:", `    memoryGiB: ${String(opts.memoryGiB)}`]
        : []),
      ...(opts.ratio !== undefined
        ? ["  residency:", `    safetyMarginRatio: ${String(opts.ratio)}`]
        : []),
      "",
    ].join("\n"),
    "utf8",
  );
}

function modelRunYaml(options: { enabled?: boolean; gateway?: boolean } = {}): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelRun",
    "metadata:",
    "  name: gemma-qa",
    "spec:",
    "  node: gpu1",
    ...(options.enabled === undefined ? [] : [`  enabled: ${String(options.enabled)}`]),
    ...(options.gateway === true ? ["  gateway: true"] : []),
    "  target:",
    "    kind: rel",
    "    value: fake-org/fake-model.gguf",
    "",
  ].join("\n");
}

function modelHostYaml(options: { enabled?: boolean } = {}): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelHost",
    "metadata:",
    "  name: mlx-host",
    "spec:",
    "  node: gpu1",
    ...(options.enabled === undefined ? [] : [`  enabled: ${String(options.enabled)}`]),
    "  hostedModels:",
    "    - rel: mlx-community/Qwen3-8B-MLX-4bit",
    "",
  ].join("\n");
}

const EXPECTED =
  "NodeRun 'gpu1' sets spec.budget.memoryGiB 24 and spec.residency.safetyMarginRatio 0.6: the explicit budget overrides the computed one, so admission and the residency planner never apply safetyMarginRatio; drop spec.residency.safetyMarginRatio or spec.budget.memoryGiB";

function expectNoInertKnobWarnings(parsed: Record<string, unknown>): void {
  expect(Object.hasOwn(parsed, "inertKnobWarnings")).toBe(false);
}

describe("llamactl.workload.apply dry-run inertKnobWarnings", () => {
  test("I1: an enabled ModelRun previews the selected NodeRun's inert ratio without changing would", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu1", { memoryGiB: 24, ratio: 0.6 });

    const parsed = await applyDryRun(modelRunYaml());

    expect(Object.keys(parsed).sort()).toEqual(["dryRun", "inertKnobWarnings", "message", "would"]);
    expect(parsed["inertKnobWarnings"]).toEqual([EXPECTED]);
    expect(parsed["would"]).toEqual({ kind: "ModelRun", name: "gemma-qa", node: "gpu1" });
    expect(parsed["message"]).toBe("would apply ModelRun gemma-qa on node gpu1");
  });

  test("I2: an enabled ModelHost carries the same inert-knob warning", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu1", { memoryGiB: 24, ratio: 0.6 });

    const parsed = await applyDryRun(modelHostYaml());

    expect(parsed["inertKnobWarnings"]).toEqual([EXPECTED]);
    expect((parsed["would"] as Record<string, unknown>)["kind"]).toBe("ModelHost");
  });

  test("I3: inert-knob warnings serialize after knob-scope warnings", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu1", { memoryGiB: 24, ratio: 0.6 });
    writeNodeRun("gpu1-tuning", "gpu1-tuning", "gpu1", { ratio: 0.6 });

    const parsed = await applyDryRun(modelRunYaml());
    const keys = Object.keys(parsed);

    expect(keys).toContain("knobScopeWarnings");
    expect(keys).toContain("inertKnobWarnings");
    expect(keys.indexOf("knobScopeWarnings")).toBeLessThan(keys.indexOf("inertKnobWarnings"));
    expect(parsed["knobScopeWarnings"]).toEqual([expect.stringContaining("NodeRun 'gpu1-tuning'")]);
    expect(parsed["inertKnobWarnings"]).toEqual([EXPECTED]);
  });

  test("I4: the tool description advertises inertKnobWarnings and its shared projection", async () => {
    const { client, server } = await connected();
    try {
      const list = await client.listTools();
      const tool = list.tools.find((candidate) => candidate.name === "llamactl.workload.apply");

      expect(tool?.description ?? "").toContain("inertKnobWarnings");
      expect(tool?.description ?? "").toContain("nodeRunInertKnobWarnings");
    } finally {
      await server.close();
      await client.close();
    }
  });

  test("G1: disabled and gateway workloads omit inertKnobWarnings", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu1", { memoryGiB: 24, ratio: 0.6 });

    expectNoInertKnobWarnings(await applyDryRun(modelRunYaml({ enabled: false })));
    expectNoInertKnobWarnings(await applyDryRun(modelRunYaml({ gateway: true })));
    expectNoInertKnobWarnings(await applyDryRun(modelHostYaml({ enabled: false })));
  });

  test("G2: partial, unrelated, and non-canonical NodeRuns omit inertKnobWarnings", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu1", { memoryGiB: 24 });
    expectNoInertKnobWarnings(await applyDryRun(modelRunYaml()));

    writeNodeRun("gpu1", "gpu1", "gpu1", { ratio: 0.6 });
    expectNoInertKnobWarnings(await applyDryRun(modelRunYaml()));

    writeNodeRun("gpu1", "gpu1", "gpu1");
    writeNodeRun("gpu2", "gpu2", "gpu2", { memoryGiB: 24, ratio: 0.6 });
    expectNoInertKnobWarnings(await applyDryRun(modelRunYaml()));

    writeNodeRun("gpu1", "gpu1", "gpu1");
    writeNodeRun("gpu1-pinned", "gpu1-pinned", "gpu1", { memoryGiB: 24, ratio: 0.6 });
    const pinned = await applyDryRun(modelRunYaml());
    expectNoInertKnobWarnings(pinned);
    expect(pinned["knobScopeWarnings"]).toEqual([expect.stringContaining("NodeRun 'gpu1-pinned'")]);
  });

  test("G4: a lone non-canonical NodeRun for spec.node is never selected", async () => {
    // The selection rule is metadata.name === spec.node: a NodeRun that only
    // points at gpu1 through its spec.node is not the gpu1 NodeRun.
    writeNodeRun("gpu1-pinned", "gpu1-pinned", "gpu1", { memoryGiB: 24, ratio: 0.6 });

    const parsed = await applyDryRun(modelRunYaml());

    expectNoInertKnobWarnings(parsed);
    expect(parsed["knobScopeWarnings"]).toEqual([expect.stringContaining("NodeRun 'gpu1-pinned'")]);
  });

  test("G5: an unrelated NodeRun sorting before spec.node is never selected", async () => {
    writeNodeRun("gpu0", "gpu0", "gpu0", { memoryGiB: 24, ratio: 0.6 });
    writeNodeRun("gpu1", "gpu1", "gpu1");

    expectNoInertKnobWarnings(await applyDryRun(modelRunYaml()));
  });

  test("G3: an unreadable workloads dir leaves the plain preview intact", async () => {
    const regularFile = join(runtimeDir, "workloads-file");
    writeFileSync(regularFile, "not a directory", "utf8");
    process.env["LLAMACTL_WORKLOADS_DIR"] = regularFile;

    const parsed = await applyDryRun(modelRunYaml());

    expect(parsed).toEqual({
      dryRun: true,
      would: { kind: "ModelRun", name: "gemma-qa", node: "gpu1" },
      message: "would apply ModelRun gemma-qa on node gpu1",
    });
  });
});
