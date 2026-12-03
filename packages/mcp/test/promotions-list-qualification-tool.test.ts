// Part of #518: MCP promotions.list flags experimental and degraded rels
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

interface PromotionRow {
  profile: string;
  preset: string;
  rel: string;
  updated_at: string;
  qualificationStage?: string;
}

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

async function listPromotions(): Promise<PromotionRow[]> {
  const { client, server } = await connected();
  const result = await client.callTool({
    name: "llamactl.promotions.list",
    arguments: {},
  });
  await server.close();
  await client.close();
  return JSON.parse(textOf(result)) as PromotionRow[];
}

function presetLine(profile: string, preset: string, rel: string): string {
  return [profile, preset, rel, UPDATED_AT].join("\t");
}

function qualificationLine(
  rel: string,
  action: "pin" | "freeze" | "applied",
  stage: string,
): string {
  return [rel, action, stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writePresetRows(lines: readonly string[]): void {
  writeFileSync(join(runtimeDir, "preset-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(runtimeDir, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

function row(profile: string, preset: string, rel: string): PromotionRow {
  return { profile, preset, rel, updated_at: UPDATED_AT };
}

function hasQualificationStage(value: PromotionRow | undefined): boolean {
  return value !== undefined && "qualificationStage" in value;
}

describe("llamactl.promotions.list qualificationStage", () => {
  test("EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("flags a rel pinned degraded as degraded", async () => {
    writePresetRows([presetLine("macbook-pro-48g", "best", "acme/deg.gguf")]);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const parsed = await listPromotions();

    expect(parsed).toEqual([
      { ...row("macbook-pro-48g", "best", "acme/deg.gguf"), qualificationStage: "degraded" },
    ]);
  });

  test("flags the builtin experimental catalog stage without an override file", async () => {
    writePresetRows([presetLine("macbook-pro-48g", "best", EXP_REL)]);

    const parsed = await listPromotions();

    expect(parsed).toEqual([
      { ...row("macbook-pro-48g", "best", EXP_REL), qualificationStage: "experimental" },
    ]);
  });

  test("flags an applied degraded stage without a pin", async () => {
    writePresetRows([presetLine("macbook-pro-48g", "best", "acme/applied.gguf")]);
    writeQualificationRows([qualificationLine("acme/applied.gguf", "applied", "degraded")]);

    const parsed = await listPromotions();

    expect(parsed).toEqual([
      { ...row("macbook-pro-48g", "best", "acme/applied.gguf"), qualificationStage: "degraded" },
    ]);
  });

  test("flags a rel pinned experimental even when the catalog never staged it", async () => {
    writePresetRows([presetLine("macbook-pro-48g", "best", "acme/pinexp.gguf")]);
    writeQualificationRows([qualificationLine("acme/pinexp.gguf", "pin", "experimental")]);

    const parsed = await listPromotions();

    expect(parsed).toEqual([
      { ...row("macbook-pro-48g", "best", "acme/pinexp.gguf"), qualificationStage: "experimental" },
    ]);
  });

  test("keeps file order and adds the key only to degraded or experimental rows", async () => {
    const degraded = row("macbook-pro-48g", "best", "acme/deg.gguf");
    const plain = row("macbook-pro-48g", "fast", "acme/plain.gguf");
    const experimental = row("balanced", "best", EXP_REL);
    const validated = row("large-128g", "best", "acme/validated.gguf");
    writePresetRows([
      presetLine(degraded.profile, degraded.preset, degraded.rel),
      presetLine(plain.profile, plain.preset, plain.rel),
      presetLine(experimental.profile, experimental.preset, experimental.rel),
      presetLine(validated.profile, validated.preset, validated.rel),
    ]);
    writeQualificationRows([
      qualificationLine(degraded.rel, "pin", "degraded"),
      qualificationLine(validated.rel, "pin", "validated"),
    ]);

    const parsed = await listPromotions();

    expect(parsed).toEqual([
      { ...degraded, qualificationStage: "degraded" },
      plain,
      { ...experimental, qualificationStage: "experimental" },
      validated,
    ]);
    expect(hasQualificationStage(parsed[1])).toBe(false);
    expect(hasQualificationStage(parsed[3])).toBe(false);
  });

  test("advertises qualificationStage in the tool description", async () => {
    const { client, server } = await connected();
    const list = await client.listTools();
    await server.close();
    await client.close();

    const tool = list.tools.find((candidate) => candidate.name === "llamactl.promotions.list");
    expect(tool?.description ?? "").toContain("qualificationStage");
  });

  test("a production pin on EXP_REL clears the catalog experimental flag", async () => {
    writePresetRows([presetLine("macbook-pro-48g", "best", EXP_REL)]);
    writeQualificationRows([qualificationLine(EXP_REL, "pin", "production")]);

    const parsed = await listPromotions();

    expect(parsed).toEqual([row("macbook-pro-48g", "best", EXP_REL)]);
    expect(hasQualificationStage(parsed[0])).toBe(false);
  });

  test("candidate, validated and production pins leave rows byte-identical", async () => {
    const candidate = row("macbook-pro-48g", "best", "acme/candidate.gguf");
    const validated = row("macbook-pro-48g", "fast", "acme/validated.gguf");
    const production = row("balanced", "best", "acme/production.gguf");
    const expected = [candidate, validated, production];
    writePresetRows([
      presetLine(candidate.profile, candidate.preset, candidate.rel),
      presetLine(validated.profile, validated.preset, validated.rel),
      presetLine(production.profile, production.preset, production.rel),
    ]);
    writeQualificationRows([
      qualificationLine(candidate.rel, "pin", "candidate"),
      qualificationLine(validated.rel, "pin", "validated"),
      qualificationLine(production.rel, "pin", "production"),
    ]);

    const parsed = await listPromotions();

    expect(parsed).toHaveLength(expected.length);
    for (const [index, expectedRow] of expected.entries()) {
      expect(JSON.stringify(parsed[index])).toBe(JSON.stringify(expectedRow));
    }
  });

  test("no preset file still returns []", async () => {
    expect(await listPromotions()).toEqual([]);
  });

  test("a freeze row alone does not flag the promotion", async () => {
    writePresetRows([presetLine("macbook-pro-48g", "best", "acme/frozen.gguf")]);
    writeQualificationRows([qualificationLine("acme/frozen.gguf", "freeze", "")]);

    const parsed = await listPromotions();

    expect(parsed).toEqual([row("macbook-pro-48g", "best", "acme/frozen.gguf")]);
    expect(hasQualificationStage(parsed[0])).toBe(false);
  });
});
