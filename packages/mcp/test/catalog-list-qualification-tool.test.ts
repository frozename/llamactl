// Part of #518: MCP catalog.list flags experimental and degraded rels
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BUILTIN_CATALOG,
  type CatalogScope,
  listCatalog as listCoreCatalog,
} from "../../core/src/catalog.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const EXP = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const GEMMA = "gemma-4-31B-it-GGUF/gemma-4-31B-it-UD-Q4_K_XL.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";

type CatalogRow = ReturnType<typeof listCoreCatalog>[number] & {
  qualificationStage?: string;
};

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

async function listCatalog(scope: CatalogScope): Promise<CatalogRow[]> {
  const { client, server } = await connected();
  const result = await client.callTool({
    name: "llamactl.catalog.list",
    arguments: { scope },
  });
  await server.close();
  await client.close();
  return JSON.parse(textOf(result)) as CatalogRow[];
}

function qualificationLine(
  rel: string,
  action: "pin" | "freeze" | "applied",
  stage: string,
): string {
  return [rel, action, stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(runtimeDir, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

function customCatalogLine(id: string, rel: string, meta: Record<string, unknown>): string {
  return [
    id,
    `${id} label`,
    "acme",
    "general",
    "candidate",
    rel,
    "acme/models",
    "gguf",
    JSON.stringify(meta),
  ].join("\t");
}

function writeCustomCatalogRows(lines: readonly string[]): void {
  writeFileSync(join(runtimeDir, "curated-models.tsv"), `${lines.join("\n")}\n`, "utf8");
}

function rowByRel(rows: readonly CatalogRow[], rel: string): CatalogRow {
  const row = rows.find((candidate) => candidate.rel === rel);
  expect(row).toBeDefined();
  if (row === undefined) throw new Error(`missing catalog row for ${rel}`);
  return row;
}

function expectUnflagged(row: CatalogRow): void {
  expect("qualificationStage" in row).toBe(false);
}

describe("llamactl.catalog.list qualificationStage", () => {
  test("sanity: EXP is builtin experimental and GEMMA is builtin unstaged", () => {
    const exp = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP);
    const gemma = BUILTIN_CATALOG.find((candidate) => candidate.rel === GEMMA);

    expect(exp?.qualification?.stage).toBe("experimental");
    expect(gemma).toBeDefined();
    expect(gemma?.qualification).toBeUndefined();
  });

  test("R1: flags the builtin experimental catalog stage without an override file", async () => {
    const rows = await listCatalog("builtin");

    expect(rowByRel(rows, EXP).qualificationStage).toBe("experimental");
  });

  test("R2: flags a builtin rel pinned degraded without changing its other keys", async () => {
    writeQualificationRows([qualificationLine(GEMMA, "pin", "degraded")]);

    const rows = await listCatalog("builtin");
    const row = rowByRel(rows, GEMMA);
    const gemma = BUILTIN_CATALOG.find((candidate) => candidate.rel === GEMMA)!;
    const { qualificationStage, ...rest } = row;

    expect(qualificationStage).toBe("degraded");
    expect(rest).toEqual(gemma);
  });

  test("R3: flags a builtin rel applied degraded without a pin", async () => {
    writeQualificationRows([qualificationLine(GEMMA, "applied", "degraded")]);

    const rows = await listCatalog("builtin");

    expect(rowByRel(rows, GEMMA).qualificationStage).toBe("degraded");
  });

  test("R4: flags a custom row whose catalog meta stage is degraded", async () => {
    writeCustomCatalogRows([
      customCatalogLine("custom-deg", "acme/custom-deg.gguf", {
        qualification: { stage: "degraded" },
      }),
    ]);

    const rows = await listCatalog("custom");

    expect(rowByRel(rows, "acme/custom-deg.gguf").qualificationStage).toBe("degraded");
  });

  test("R5: flags a custom-only rel pinned experimental in scope all", async () => {
    writeCustomCatalogRows([customCatalogLine("custom-plain", "acme/custom-plain.gguf", {})]);
    writeQualificationRows([qualificationLine("acme/custom-plain.gguf", "pin", "experimental")]);

    const rows = await listCatalog("all");

    expect(rowByRel(rows, "acme/custom-plain.gguf").qualificationStage).toBe("experimental");
  });

  test("R6: advertises qualificationStage in the tool description", async () => {
    const { client, server } = await connected();
    const list = await client.listTools();
    await server.close();
    await client.close();

    const tool = list.tools.find((candidate) => candidate.name === "llamactl.catalog.list");
    expect(tool?.description ?? "").toContain("qualificationStage");
  });

  test("G1 guard: unflagged rows keep exact catalog shape, count and order", async () => {
    const riskyRels = new Set(
      BUILTIN_CATALOG.filter(
        (row) =>
          row.qualification?.stage === "experimental" || row.qualification?.stage === "degraded",
      ).map((row) => row.rel),
    );

    for (const scope of ["builtin", "all"] as const) {
      const rows = await listCatalog(scope);
      const expected = listCoreCatalog(scope);

      expect(rows).toHaveLength(expected.length);
      expect(rows.map((row) => row.rel)).toEqual(expected.map((row) => row.rel));
      for (const [index, expectedRow] of expected.entries()) {
        if (riskyRels.has(expectedRow.rel)) continue;
        expectUnflagged(rows[index]!);
        expect(rows[index]).toEqual(expectedRow);
      }
    }
  });

  test("G2 guard: GEMMA pinned candidate, production or validated stays unflagged", async () => {
    for (const stage of ["candidate", "production", "validated"] as const) {
      writeQualificationRows([qualificationLine(GEMMA, "pin", stage)]);

      const rows = await listCatalog("builtin");

      expectUnflagged(rowByRel(rows, GEMMA));
    }
  });

  test("G3 guard: a pin wins over applied experimental in either file order", async () => {
    const lines = [
      qualificationLine(EXP, "applied", "experimental"),
      qualificationLine(EXP, "pin", "validated"),
    ];

    for (const reverse of [false, true]) {
      writeQualificationRows(reverse ? [...lines].reverse() : lines);

      const rows = await listCatalog("builtin");

      expectUnflagged(rowByRel(rows, EXP));
    }
  });

  test("G4 guard: a freeze-only row leaves EXP flagged experimental", async () => {
    writeQualificationRows([qualificationLine(EXP, "freeze", "")]);

    const rows = await listCatalog("builtin");

    expect(rowByRel(rows, EXP).qualificationStage).toBe("experimental");
  });
});
