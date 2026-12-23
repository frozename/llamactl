import { type LeaderboardRow, upsertRow } from "@llamactl/eval";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { registerModelsLeaderboardTool } from "../src/tools/models-leaderboard.js";

type ProjectedLeaderboardRow = LeaderboardRow & {
  qualificationStage?: string;
};

type QualificationAction = "pin" | "freeze" | "applied";

const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";

const LEADERBOARD_KEYS = [
  "asof",
  "composite",
  "context_16k_score",
  "context_8k_score",
  "json_score",
  "model",
  "node",
  "tool_call_score",
  "throughput_tps",
  "ttft_ms",
  "ub",
];

const ENV_KEYS = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MACHINE_PROFILE",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

let dir = "";
let savedEnv: [EnvKey, string | undefined][] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-mcp-leaderboard-qualification-"));
  savedEnv = ENV_KEYS.map((key) => [key, process.env[key]]);
  process.env["DEV_STORAGE"] = dir;
  process.env["LOCAL_AI_RUNTIME_DIR"] = dir;
  process.env["LLAMA_CPP_MACHINE_PROFILE"] = "macbook-pro-48g";
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = join(dir, "qualification-overrides.tsv");
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(dir, "curated-models.tsv");
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

function seedDb(rows: LeaderboardRow[]): void {
  mkdirSync(join(dir, "eval"), { recursive: true });
  const db = new Database(join(dir, "eval", "leaderboard.sqlite"));
  for (const row of rows) {
    upsertRow(db, row);
  }
  db.close();
}

function qualificationLine(
  rel: string,
  action: QualificationAction,
  stage: string,
  reason = "eval regressed",
): string {
  return [rel, action, stage, "op", reason, "2026-01-01T00:00:00Z"].join("\t");
}

function seedOverrides(lines: readonly string[]): void {
  writeFileSync(
    join(dir, "qualification-overrides.tsv"),
    lines.map((line) => `${line}\n`).join(""),
    "utf8",
  );
}

async function connected(): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerModelsLeaderboardTool(server);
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

async function rowsOf(
  client: Client,
  args: Record<string, unknown> = {},
): Promise<ProjectedLeaderboardRow[]> {
  const result = await client.callTool({ name: "llamactl.models.leaderboard", arguments: args });
  expect(errorFlagOf(result)).toBeFalsy();
  return JSON.parse(textOf(result)) as ProjectedLeaderboardRow[];
}

function row(
  model: string,
  composite: number,
  extra: Partial<LeaderboardRow> = {},
): LeaderboardRow {
  const base: LeaderboardRow = {
    model,
    node: "mac-mini",
    ub: 512,
    throughput_tps: 50,
    ttft_ms: 100,
    tool_call_score: 0.9,
    context_8k_score: 0.8,
    context_16k_score: null,
    json_score: 0.9,
    composite,
    asof: "2026-07-01T00:00:00Z",
  };
  return { ...base, ...extra };
}

function seedMixedRows(): void {
  seedDb([row("org/plain.gguf", 0.95), row(EXP_REL, 0.9), row("acme/deg.gguf", 0.8)]);
  seedOverrides([qualificationLine("acme/deg.gguf", "pin", "degraded")]);
}

test("F0 fixture guard: the builtin catalog marks EXP_REL experimental", () => {
  expect(BUILTIN_CATALOG.find((entry) => entry.rel === EXP_REL)?.qualification?.stage).toBe(
    "experimental",
  );
});

describe("models.leaderboard qualification signals", () => {
  test("R1: a degraded pin adds qualificationStage to the leaderboard row", async () => {
    seedDb([row("acme/deg.gguf", 0.9)]);
    seedOverrides([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const rows = await rowsOf(await connected());

    expect(rows[0]).toEqual({
      ...row("acme/deg.gguf", 0.9),
      qualificationStage: "degraded",
    });
  });

  test("R2: a builtin experimental rel is flagged without an overrides file", async () => {
    seedDb([row(EXP_REL, 0.9)]);

    const rows = await rowsOf(await connected());

    expect(rows[0]?.qualificationStage).toBe("experimental");
  });

  test("R3: an applied row at experimental is flagged", async () => {
    seedDb([row("acme/applied.gguf", 0.9)]);
    seedOverrides([qualificationLine("acme/applied.gguf", "applied", "experimental")]);

    const rows = await rowsOf(await connected());

    expect(rows[0]?.qualificationStage).toBe("experimental");
  });

  test("R4: mixed rows keep composite order and stage signals", async () => {
    seedMixedRows();

    const rows = await rowsOf(await connected());

    expect(rows.map((entry) => entry.model)).toEqual(["org/plain.gguf", EXP_REL, "acme/deg.gguf"]);
    expect(rows.map((entry) => entry.qualificationStage ?? null)).toEqual([
      null,
      "experimental",
      "degraded",
    ]);
    expect("qualificationStage" in rows[0]!).toBe(false);
  });

  test("R5: stage signals survive a min_tool_call_score filter", async () => {
    seedMixedRows();

    const rows = await rowsOf(await connected(), { min_tool_call_score: 0 });

    expect(rows.map((entry) => entry.model)).toEqual(["org/plain.gguf", EXP_REL, "acme/deg.gguf"]);
    expect(rows.map((entry) => entry.qualificationStage ?? null)).toEqual([
      null,
      "experimental",
      "degraded",
    ]);
    expect("qualificationStage" in rows[0]!).toBe(false);
  });

  test("R6: a freeze-only override leaves EXP_REL flagged experimental", async () => {
    seedDb([row(EXP_REL, 0.9)]);
    seedOverrides([qualificationLine(EXP_REL, "freeze", "", "hold")]);

    const rows = await rowsOf(await connected());

    expect(rows[0]?.qualificationStage).toBe("experimental");
  });

  test("R7: the tool description advertises qualificationStage", async () => {
    const client = await connected();

    const description = (await client.listTools()).tools.find(
      (tool) => tool.name === "llamactl.models.leaderboard",
    )?.description;

    expect(description ?? "").toContain("qualificationStage");
  });

  test("G1 guard: an unstaged model exposes exactly the leaderboard keys", async () => {
    seedDb([row("gemma4-26b-a4b", 0.9)]);

    const rows = await rowsOf(await connected());

    expect(Object.keys(rows[0]!).sort()).toEqual([...LEADERBOARD_KEYS].sort());
  });

  test("G2 guard: production and validated pins each give no qualificationStage key", async () => {
    seedDb([row("acme/prod.gguf", 0.9), row("acme/val.gguf", 0.8)]);
    seedOverrides([
      qualificationLine("acme/prod.gguf", "pin", "production"),
      qualificationLine("acme/val.gguf", "pin", "validated"),
    ]);

    const rows = await rowsOf(await connected());

    expect(rows).toHaveLength(2);
    for (const entry of rows) {
      expect("qualificationStage" in entry).toBe(false);
    }
  });

  test("G3 guard: a validated pin wins over EXP_REL's builtin experimental stage", async () => {
    seedDb([row(EXP_REL, 0.9)]);
    seedOverrides([qualificationLine(EXP_REL, "pin", "validated")]);

    const rows = await rowsOf(await connected());

    expect("qualificationStage" in rows[0]!).toBe(false);
  });

  test("G4 guard: a missing leaderboard database returns [] without creating it", async () => {
    const rows = await rowsOf(await connected());

    expect(rows).toEqual([]);
    expect(existsSync(join(dir, "eval", "leaderboard.sqlite"))).toBe(false);
  });
});
