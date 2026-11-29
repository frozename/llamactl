import type {
  CallToolResult,
  CompatibilityCallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { registerOperatorTools } from "../src/tools/operator.js";

/**
 * RED pins for frozename/llamactl#518: `llamactl.bench.history` must join
 * each row against the effective catalog qualification stage so operators
 * can see degraded and experimental models in bench output. Only those
 * signal stages are projected; validated and production stay keyless.
 */

type ProjectedRow = {
  updated_at: string;
  machine: string;
  rel: string;
  mode: string;
  profile: string;
  gen_ts: string;
  prompt_ts: string;
  build: string;
  qualificationStage?: string;
};

type HistoryPayload = {
  count: number;
  total: number;
  legacyCount: number;
  rows: ProjectedRow[];
};

type Seed = {
  updated_at: string;
  rel: string;
  machine?: string;
  mode?: string;
  ctx?: string;
  build?: string;
  profile?: string;
  gen_ts?: string;
  prompt_ts?: string;
  launch_args?: string;
};

type QualificationAction = "pin" | "freeze" | "applied";

const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";

const PROJECTED_KEYS = [
  "build",
  "gen_ts",
  "machine",
  "mode",
  "profile",
  "prompt_ts",
  "rel",
  "updated_at",
];

const ENV_KEYS = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MACHINE_PROFILE",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

let runtimeDir = "";
let savedEnv: [EnvKey, string | undefined][] = [];

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-bench-history-qualification-"));
  savedEnv = ENV_KEYS.map((key) => [key, process.env[key]]);
  process.env["DEV_STORAGE"] = runtimeDir;
  process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir;
  process.env["LLAMA_CPP_MACHINE_PROFILE"] = "macbook-pro-48g";
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = qualificationFile();
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(runtimeDir, "curated-models.tsv");
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  rmSync(runtimeDir, { recursive: true, force: true });
});

function historyFile(): string {
  return join(runtimeDir, "llama-bench-history.tsv");
}

function qualificationFile(): string {
  return join(runtimeDir, "qualification-overrides.tsv");
}

function currentRow(seed: Seed): string {
  return [
    seed.updated_at,
    seed.machine ?? "macbook-pro-48g",
    seed.rel,
    seed.mode ?? "text",
    seed.ctx ?? "8192",
    seed.build ?? "b4900",
    seed.profile ?? "gen=41.7 prompt=288.4",
    seed.gen_ts ?? "41.7",
    seed.prompt_ts ?? "288.4",
    seed.launch_args ?? "--np 1",
  ].join("\t");
}

function legacyRow(seed: { updated_at: string; rel: string }): string {
  return [seed.updated_at, seed.rel, "gen=9.9 prompt=50.0", "9.9", "50.0", "--np 1"].join("\t");
}

function qualificationLine(
  rel: string,
  action: QualificationAction,
  stage: string,
  reason = "bench regressed",
): string {
  return [rel, action, stage, "op", reason, "2026-01-01T00:00:00Z"].join("\t");
}

function seedHistory(rows: string[]): void {
  writeFileSync(historyFile(), rows.map((row) => `${row}\n`).join(""), "utf8");
}

function seedOverrides(rows: string[]): void {
  writeFileSync(qualificationFile(), rows.map((row) => `${row}\n`).join(""), "utf8");
}

async function connected(): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerOperatorTools(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

function errorFlagOf(result: unknown): boolean | undefined {
  return (result as { isError?: boolean }).isError;
}

function payloadOf(result: unknown): HistoryPayload {
  return JSON.parse(textOf(result)) as HistoryPayload;
}

async function callHistory(
  client: Client,
  args: Record<string, unknown>,
): Promise<CallToolResult | CompatibilityCallToolResult> {
  return await client.callTool({ name: "llamactl.bench.history", arguments: args });
}

async function historyOf(args: Record<string, unknown>): Promise<HistoryPayload> {
  const client = await connected();
  const result = await callHistory(client, args);
  expect(errorFlagOf(result)).toBeFalsy();
  return payloadOf(result);
}

test("fixture guard: the builtin catalog marks EXP_REL experimental", () => {
  const row = BUILTIN_CATALOG.find((model) => model.rel === EXP_REL);

  expect(row).toBeDefined();
  expect(row?.qualification?.stage).toBe("experimental");
});

describe("bench.history qualification signals", () => {
  test("R1: a degraded pin adds qualificationStage to the projected row", async () => {
    seedHistory([currentRow({ updated_at: "2026-03-01T00:00:00.000Z", rel: "acme/deg.gguf" })]);
    seedOverrides([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const parsed = await historyOf({});

    expect(parsed.rows[0]).toEqual({
      updated_at: "2026-03-01T00:00:00.000Z",
      machine: "macbook-pro-48g",
      rel: "acme/deg.gguf",
      mode: "text",
      profile: "gen=41.7 prompt=288.4",
      gen_ts: "41.7",
      prompt_ts: "288.4",
      build: "b4900",
      qualificationStage: "degraded",
    });
  });

  test("R2: a builtin experimental rel is flagged without an overrides file", async () => {
    seedHistory([currentRow({ updated_at: "2026-03-01T00:00:00.000Z", rel: EXP_REL })]);

    const parsed = await historyOf({});

    expect(parsed.rows[0]?.qualificationStage).toBe("experimental");
  });

  test("R3: an applied row at experimental is flagged", async () => {
    seedHistory([currentRow({ updated_at: "2026-03-01T00:00:00.000Z", rel: "acme/applied.gguf" })]);
    seedOverrides([qualificationLine("acme/applied.gguf", "applied", "experimental")]);

    const parsed = await historyOf({});

    expect(parsed.rows[0]?.qualificationStage).toBe("experimental");
  });

  test("R4: mixed rows keep stage order and the rel-filtered flag", async () => {
    seedHistory([
      currentRow({ updated_at: "2026-03-01T00:00:00.000Z", rel: "org/plain.gguf" }),
      currentRow({ updated_at: "2026-02-01T00:00:00.000Z", rel: EXP_REL }),
      currentRow({ updated_at: "2026-01-01T00:00:00.000Z", rel: "acme/deg.gguf" }),
    ]);
    seedOverrides([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const parsed = await historyOf({});

    expect(parsed.rows.map((row) => row.qualificationStage ?? null)).toEqual([
      null,
      "experimental",
      "degraded",
    ]);

    const filtered = await historyOf({ rel: "acme/deg.gguf" });

    expect(filtered.rows).toHaveLength(1);
    expect(filtered.rows[0]?.rel).toBe("acme/deg.gguf");
    expect(filtered.rows[0]?.qualificationStage).toBe("degraded");
  });

  test("R5: the tool description advertises qualificationStage", async () => {
    const client = await connected();

    const list = await client.listTools();
    const tool = list.tools.find((candidate) => candidate.name === "llamactl.bench.history");

    expect(tool).toBeDefined();
    expect(tool?.description ?? "").toContain("qualificationStage");
  });

  test("G1: an unstaged rel exposes exactly the projected keys only", async () => {
    seedHistory([currentRow({ updated_at: "2026-03-01T00:00:00.000Z", rel: "org/plain.gguf" })]);

    const parsed = await historyOf({});
    const row = parsed.rows[0]!;

    expect([...Object.keys(row)].sort()).toEqual(PROJECTED_KEYS);
    expect("qualificationStage" in row).toBe(false);
  });

  test("G2: production and validated pins each give no qualificationStage key", async () => {
    seedHistory([
      currentRow({ updated_at: "2026-03-01T00:00:00.000Z", rel: "acme/prod.gguf" }),
      currentRow({ updated_at: "2026-02-01T00:00:00.000Z", rel: "acme/valid.gguf" }),
    ]);
    seedOverrides([
      qualificationLine("acme/prod.gguf", "pin", "production"),
      qualificationLine("acme/valid.gguf", "pin", "validated"),
    ]);

    const parsed = await historyOf({});

    expect(parsed.rows).toHaveLength(2);
    for (const row of parsed.rows) {
      expect("qualificationStage" in row).toBe(false);
    }
  });

  test("G3: a validated pin wins over EXP_REL's builtin experimental stage", async () => {
    seedHistory([currentRow({ updated_at: "2026-03-01T00:00:00.000Z", rel: EXP_REL })]);
    seedOverrides([qualificationLine(EXP_REL, "pin", "validated")]);

    const parsed = await historyOf({});
    const row = parsed.rows[0]!;

    expect("qualificationStage" in row).toBe(false);
  });

  test("G4: a freeze-only row leaves EXP_REL flagged experimental", async () => {
    seedHistory([currentRow({ updated_at: "2026-03-01T00:00:00.000Z", rel: EXP_REL })]);
    seedOverrides([qualificationLine(EXP_REL, "freeze", "", "hold promotions")]);

    const parsed = await historyOf({});

    expect(parsed.rows[0]?.qualificationStage).toBe("experimental");
  });

  test("G5: count, total and legacyCount are unchanged when rows are flagged", async () => {
    seedHistory([
      currentRow({ updated_at: "2026-03-01T00:00:00.000Z", rel: "acme/deg.gguf" }),
      legacyRow({ updated_at: "2025-11-01T00:00:00.000Z", rel: "acme/legacy.gguf" }),
    ]);
    seedOverrides([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const parsed = await historyOf({});

    expect(parsed.count).toBe(1);
    expect(parsed.total).toBe(1);
    expect(parsed.legacyCount).toBe(1);
  });
});
