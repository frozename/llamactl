// Part of #518: MCP catalog.promote / promoteDelete flag experimental and degraded rels
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const PROFILE = "macbook-pro-48g";
const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";
// Asymmetric matcher cast to `string` so the row literals stay free of `any`.
const ANY_STRING = expect.any(String) as unknown as string;

interface PromotionRow {
  profile: string;
  preset: string;
  rel: string;
  updated_at: string;
  qualificationStage?: string;
}

interface PromoteWetResult {
  ok: boolean;
  promotions: PromotionRow[];
}

interface PromoteDryRunResult {
  dryRun: boolean;
  prior: PromotionRow | null;
  next: {
    profile: string;
    preset: string;
    rel: string;
    qualificationStage?: string;
  };
  refused?: string;
  message: string;
}

interface PromoteDeleteWetResult {
  ok: boolean;
  removed: boolean;
  promotions: PromotionRow[];
}

interface PromoteDeleteDryRunResult {
  dryRun: boolean;
  prior: PromotionRow | null;
  message: string;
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

async function callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { client, server } = await connected();
  const result = await client.callTool({ name, arguments: args });
  await server.close();
  await client.close();
  return JSON.parse(textOf(result)) as T;
}

function presetLine(profile: string, preset: string, rel: string): string {
  return [profile, preset, rel, UPDATED_AT].join("\t");
}

function qualificationLine(
  rel: string,
  action: "pin" | "freeze" | "applied",
  stage: string,
): string {
  return [rel, action, stage, "op", "reason", UPDATED_AT].join("\t");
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

function auditLines(server: string): Record<string, unknown>[] {
  if (!existsSync(auditDir)) return [];
  const files = readdirSync(auditDir).filter((f) => f.startsWith(`${server}-`));
  const out: Record<string, unknown>[] = [];
  for (const f of files) {
    const body = readFileSync(join(auditDir, f), "utf8");
    for (const line of body.trim().split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

function expectPresetTsvShape(): void {
  const body = readFileSync(join(runtimeDir, "preset-overrides.tsv"), "utf8");
  expect(body).not.toContain("qualificationStage");
  for (const line of body.trim().split("\n")) {
    expect(line.split("\t")).toHaveLength(4);
  }
}

describe("llamactl.catalog.promote/promoteDelete qualificationStage", () => {
  test("EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("R1 wet promote flags a rel pinned degraded", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const parsed = await callTool<PromoteWetResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: "acme/deg.gguf",
      dryRun: false,
    });

    expect(parsed.ok).toBe(true);
    expect(parsed.promotions).toEqual([
      {
        profile: PROFILE,
        preset: "best",
        rel: "acme/deg.gguf",
        updated_at: ANY_STRING,
        qualificationStage: "degraded",
      },
    ]);
    expectPresetTsvShape();
  });

  test("R2 wet promote flags existing rows and preserves file order", async () => {
    writePresetRows([
      presetLine(PROFILE, "vision", EXP_REL),
      presetLine(PROFILE, "fast", "acme/applied.gguf"),
      presetLine(PROFILE, "balanced", "acme/val.gguf"),
    ]);
    writeQualificationRows([
      qualificationLine("acme/applied.gguf", "applied", "degraded"),
      qualificationLine("acme/val.gguf", "pin", "validated"),
    ]);

    const parsed = await callTool<PromoteWetResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: "acme/plain.gguf",
      dryRun: false,
    });

    expect(parsed.ok).toBe(true);
    expect(parsed.promotions).toEqual([
      { ...row(PROFILE, "vision", EXP_REL), qualificationStage: "experimental" },
      { ...row(PROFILE, "fast", "acme/applied.gguf"), qualificationStage: "degraded" },
      row(PROFILE, "balanced", "acme/val.gguf"),
      {
        profile: PROFILE,
        preset: "best",
        rel: "acme/plain.gguf",
        updated_at: ANY_STRING,
      },
    ]);
    expect("qualificationStage" in parsed.promotions[2]!).toBe(false);
    expect("qualificationStage" in parsed.promotions[3]!).toBe(false);
    expectPresetTsvShape();
  });

  test("R3 pin validated overrides applied degraded and leaves the row unflagged", async () => {
    writeQualificationRows([
      qualificationLine("acme/x.gguf", "applied", "degraded"),
      qualificationLine("acme/x.gguf", "pin", "validated"),
    ]);

    const parsed = await callTool<PromoteWetResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: "acme/x.gguf",
      dryRun: false,
    });

    expect(parsed.ok).toBe(true);
    expect(parsed.promotions).toEqual([
      {
        profile: PROFILE,
        preset: "best",
        rel: "acme/x.gguf",
        updated_at: ANY_STRING,
      },
    ]);
    expect("qualificationStage" in parsed.promotions[0]!).toBe(false);
  });

  test("R3 pin degraded overrides applied validated and flags the row", async () => {
    writeQualificationRows([
      qualificationLine("acme/x.gguf", "applied", "validated"),
      qualificationLine("acme/x.gguf", "pin", "degraded"),
    ]);

    const parsed = await callTool<PromoteWetResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: "acme/x.gguf",
      dryRun: false,
    });

    expect(parsed.ok).toBe(true);
    expect(parsed.promotions).toEqual([
      {
        profile: PROFILE,
        preset: "best",
        rel: "acme/x.gguf",
        updated_at: ANY_STRING,
        qualificationStage: "degraded",
      },
    ]);
  });

  test("R4 wet promoteDelete flags the surviving rows", async () => {
    writePresetRows([
      presetLine(PROFILE, "best", EXP_REL),
      presetLine(PROFILE, "fast", "acme/deg.gguf"),
      presetLine(PROFILE, "balanced", "acme/plain.gguf"),
    ]);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const parsed = await callTool<PromoteDeleteWetResult>("llamactl.catalog.promoteDelete", {
      profile: PROFILE,
      preset: "balanced",
      dryRun: false,
    });

    expect(parsed.ok).toBe(true);
    expect(parsed.removed).toBe(true);
    expect(parsed.promotions).toEqual([
      { ...row(PROFILE, "best", EXP_REL), qualificationStage: "experimental" },
      { ...row(PROFILE, "fast", "acme/deg.gguf"), qualificationStage: "degraded" },
    ]);
  });

  test("R5 dry-run promote flags prior and next without writing", async () => {
    writePresetRows([presetLine(PROFILE, "best", EXP_REL)]);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);
    const file = join(runtimeDir, "preset-overrides.tsv");
    const before = readFileSync(file, "utf8");

    const parsed = await callTool<PromoteDryRunResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: "acme/deg.gguf",
      dryRun: true,
    });

    expect(parsed.dryRun).toBe(true);
    expect(parsed.prior).toEqual({
      ...row(PROFILE, "best", EXP_REL),
      qualificationStage: "experimental",
    });
    expect(parsed.next).toEqual({
      profile: PROFILE,
      preset: "best",
      rel: "acme/deg.gguf",
      qualificationStage: "degraded",
    });
    expect(parsed.message).toBe(
      `would replace ${EXP_REL} with acme/deg.gguf for (${PROFILE}, best)`,
    );
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("R6 dry-run promoteDelete flags the row it would remove", async () => {
    writePresetRows([presetLine(PROFILE, "fast", "acme/deg.gguf")]);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const parsed = await callTool<PromoteDeleteDryRunResult>("llamactl.catalog.promoteDelete", {
      profile: PROFILE,
      preset: "fast",
      dryRun: true,
    });

    expect(parsed.dryRun).toBe(true);
    expect(parsed.prior).toEqual({
      ...row(PROFILE, "fast", "acme/deg.gguf"),
      qualificationStage: "degraded",
    });
    expect(parsed.message).toBe(`would remove (${PROFILE}, fast) → acme/deg.gguf`);
  });

  test("R7 listTools descriptions advertise qualificationStage", async () => {
    const { client, server } = await connected();
    const list = await client.listTools();
    await server.close();
    await client.close();

    for (const name of ["llamactl.catalog.promote", "llamactl.catalog.promoteDelete"]) {
      const tool = list.tools.find((candidate) => candidate.name === name);
      expect(tool?.description ?? "").toContain("qualificationStage");
    }
  });

  test("G1 wet promote keeps qualificationStage out of the preset TSV", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    await callTool<PromoteWetResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: "acme/deg.gguf",
      dryRun: false,
    });

    expectPresetTsvShape();
  });

  test("G2 wet audit results stay stage-free row counts", async () => {
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    await callTool<PromoteWetResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: "acme/deg.gguf",
      dryRun: false,
    });
    await callTool<PromoteDeleteWetResult>("llamactl.catalog.promoteDelete", {
      profile: PROFILE,
      preset: "best",
      dryRun: false,
    });

    const audits = auditLines("llamactl");
    const promote = audits.find((line) => line["tool"] === "llamactl.catalog.promote");
    const promoteDelete = audits.find((line) => line["tool"] === "llamactl.catalog.promoteDelete");
    expect(promote?.["result"]).toEqual({ ok: true, rows: 1 });
    expect(promoteDelete?.["result"]).toEqual({ removed: true, rows: 0 });
  });

  test("G3 dry-run promote of EXP_REL stays a refusal and writes no file", async () => {
    const parsed = await callTool<PromoteDryRunResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: EXP_REL,
      dryRun: true,
    });

    expect(parsed.refused).toContain("is experimental (#518)");
    expect(parsed.message.startsWith("would refuse")).toBe(true);
    expect(parsed.prior).toBeNull();
    expect(parsed.next).toEqual({
      profile: PROFILE,
      preset: "best",
      rel: EXP_REL,
      qualificationStage: "experimental",
    });
    expect(existsSync(join(runtimeDir, "preset-overrides.tsv"))).toBe(false);
  });

  test("G3 dry-run refusal over an experimental prior flags prior and next", async () => {
    writePresetRows([presetLine(PROFILE, "best", "acme/exp-prior.gguf")]);
    writeQualificationRows([qualificationLine("acme/exp-prior.gguf", "pin", "experimental")]);
    const file = join(runtimeDir, "preset-overrides.tsv");
    const before = readFileSync(file, "utf8");

    const parsed = await callTool<PromoteDryRunResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: EXP_REL,
      dryRun: true,
    });

    expect(parsed.refused).toContain("is experimental (#518)");
    expect(parsed.prior).toEqual({
      ...row(PROFILE, "best", "acme/exp-prior.gguf"),
      qualificationStage: "experimental",
    });
    expect(parsed.next).toEqual({
      profile: PROFILE,
      preset: "best",
      rel: EXP_REL,
      qualificationStage: "experimental",
    });
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("G5 dry-run promote leaves prior and next pinned validated unflagged", async () => {
    writePresetRows([presetLine(PROFILE, "best", "acme/val-prior.gguf")]);
    writeQualificationRows([
      qualificationLine("acme/val-prior.gguf", "pin", "validated"),
      qualificationLine("acme/val-next.gguf", "pin", "validated"),
    ]);

    const parsed = await callTool<PromoteDryRunResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: "acme/val-next.gguf",
      dryRun: true,
    });

    expect(parsed.refused).toBeUndefined();
    expect(parsed.prior).toEqual(row(PROFILE, "best", "acme/val-prior.gguf"));
    expect(parsed.next).toEqual({ profile: PROFILE, preset: "best", rel: "acme/val-next.gguf" });
    expect("qualificationStage" in parsed.prior!).toBe(false);
    expect("qualificationStage" in parsed.next).toBe(false);
  });

  test("G5 dry-run promoteDelete leaves a prior pinned validated unflagged", async () => {
    writePresetRows([presetLine(PROFILE, "fast", "acme/val-prior.gguf")]);
    writeQualificationRows([qualificationLine("acme/val-prior.gguf", "pin", "validated")]);

    const parsed = await callTool<PromoteDeleteDryRunResult>("llamactl.catalog.promoteDelete", {
      profile: PROFILE,
      preset: "fast",
      dryRun: true,
    });

    expect(parsed.prior).toEqual(row(PROFILE, "fast", "acme/val-prior.gguf"));
    expect("qualificationStage" in parsed.prior!).toBe(false);
  });

  test("G4 wet promote with no stage leaves the row unflagged", async () => {
    const parsed = await callTool<PromoteWetResult>("llamactl.catalog.promote", {
      profile: PROFILE,
      preset: "best",
      rel: "acme/plain.gguf",
      dryRun: false,
    });

    expect(parsed.ok).toBe(true);
    expect(parsed.promotions).toEqual([
      {
        profile: PROFILE,
        preset: "best",
        rel: "acme/plain.gguf",
        updated_at: ANY_STRING,
      },
    ]);
    expect("qualificationStage" in parsed.promotions[0]!).toBe(false);
  });
});
