// Part of #519: MCP workload.apply dry-run surfaces mis-scoped NodeRun knobs.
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

function expectNoKnobScopeWarnings(parsed: Record<string, unknown>): void {
  expect(Object.hasOwn(parsed, "knobScopeWarnings")).toBe(false);
}

describe("llamactl.workload.apply dry-run knobScopeWarnings", () => {
  test("K1: an enabled ModelRun previews one mis-scoped residency NodeRun without changing would", async () => {
    writeNodeRun("gpu1-tuning", "gpu1-tuning", "gpu1", { ratio: 0.6 });

    const parsed = await applyDryRun(modelRunYaml());
    const warnings = parsed["knobScopeWarnings"];

    expect(Object.keys(parsed).sort()).toEqual(["dryRun", "knobScopeWarnings", "message", "would"]);
    expect(parsed["dryRun"]).toBe(true);
    expect(warnings).toEqual([
      expect.stringContaining(
        "NodeRun 'gpu1-tuning' sets spec.residency but metadata.name 'gpu1-tuning' differs from spec.node 'gpu1'",
      ),
    ]);
    expect(parsed["would"]).toEqual({ kind: "ModelRun", name: "gemma-qa", node: "gpu1" });
    expect(parsed["message"]).toBe("would apply ModelRun gemma-qa on node gpu1");
  });

  test("K2: mis-scoped NodeRun warnings are sorted by metadata.name, not file write order", async () => {
    writeNodeRun("zz-tuning", "zz-tuning", "gpu1", { memoryGiB: 8 });
    writeNodeRun("aa-tuning", "aa-tuning", "gpu1", { ratio: 0.6 });

    const parsed = await applyDryRun(modelRunYaml());
    const warnings = parsed["knobScopeWarnings"];

    expect(warnings).toEqual([
      expect.stringContaining("NodeRun 'aa-tuning'"),
      expect.stringContaining("NodeRun 'zz-tuning'"),
    ]);
    expect((warnings as string[])[1]).toContain("spec.budget");
  });

  test("K3: a NodeRun named for the workload node but scoped elsewhere is still reported", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu2", { ratio: 0.6 });

    const parsed = await applyDryRun(modelRunYaml());

    expect(parsed["knobScopeWarnings"]).toEqual([
      expect.stringContaining("metadata.name 'gpu1' differs from spec.node 'gpu2'"),
    ]);
  });

  test("K4: an enabled ModelHost carries the same dry-run knob-scope warning", async () => {
    writeNodeRun("gpu1-tuning", "gpu1-tuning", "gpu1", { ratio: 0.6 });

    const parsed = await applyDryRun(modelHostYaml());

    expect(parsed["knobScopeWarnings"]).toEqual([
      expect.stringContaining(
        "NodeRun 'gpu1-tuning' sets spec.residency but metadata.name 'gpu1-tuning' differs from spec.node 'gpu1'",
      ),
    ]);
    expect(parsed["would"]).toEqual({ kind: "ModelHost", name: "mlx-host", node: "gpu1" });
  });

  test("G1: disabled and gateway workloads omit knobScopeWarnings", async () => {
    writeNodeRun("gpu1-tuning", "gpu1-tuning", "gpu1", { ratio: 0.6 });

    expectNoKnobScopeWarnings(await applyDryRun(modelRunYaml({ enabled: false })));
    expectNoKnobScopeWarnings(await applyDryRun(modelHostYaml({ enabled: false })));
    expectNoKnobScopeWarnings(await applyDryRun(modelRunYaml({ gateway: true })));
  });

  test("G2: correctly scoped, infra-only, and unrelated NodeRuns omit knobScopeWarnings", async () => {
    writeNodeRun("gpu1", "gpu1", "gpu1", { ratio: 0.6 });
    writeNodeRun("gpu1-infra", "gpu1-infra", "gpu1");
    writeNodeRun("gpu2-tuning", "gpu2-tuning", "gpu2", { ratio: 0.6 });

    const parsed = await applyDryRun(modelRunYaml());

    expectNoKnobScopeWarnings(parsed);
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
    expectNoKnobScopeWarnings(parsed);
  });

  test("G4: an invalid YAML manifest remains an error without knobScopeWarnings", async () => {
    const parsed = await applyDryRun("kind: [unterminated\n");

    expect(parsed["ok"]).toBe(false);
    expect(parsed["error"]).toEqual(expect.stringMatching(/^invalid workload manifest/));
    expectNoKnobScopeWarnings(parsed);
  });
});
