// Part of #518: Ops Chat promotions.list and bench.history flag experimental and degraded rels
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { router } from "../src/router.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const PROMOTIONS_TOOL = "llamactl.promotions.list";
const BENCH_HISTORY_TOOL = "llamactl.bench.history";
const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";

type PromotionRow = {
  profile: string;
  preset: string;
  rel: string;
  updated_at: string;
  qualificationStage?: string;
};

type BenchHistoryRow = {
  updated_at: string;
  machine: string;
  rel: string;
  mode: string;
  ctx: string;
  build: string;
  profile: string;
  gen_ts: string;
  prompt_ts: string;
  launch_args: string;
  kind: "current" | "legacy";
  qualificationStage?: string;
};

type CurrentBenchSeed = {
  updated_at: string;
  rel: string;
  machine?: string;
  mode?: "text" | "vision";
  ctx?: string;
  build?: string;
  profile?: string;
  gen_ts?: string;
  prompt_ts?: string;
  launch_args?: string;
};

const originalEnv = { ...process.env };
let root = "";
let runtimeDir = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-qualification-"));
  runtimeDir = join(root, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: join(root, "dev"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(root, "preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(root, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(root, "curated-models.tsv"),
    LLAMACTL_WORKLOADS_DIR: join(root, "workloads"),
    LLAMACTL_CONFIG: join(root, "config"),
    LLAMACTL_OPS_CHAT_AUDIT: join(root, "ops-chat", "audit.jsonl"),
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LLAMA_CPP_MODELS: join(root, "models"),
  });
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  rmSync(root, { recursive: true, force: true });
  root = "";
  runtimeDir = "";
});

function presetFile(): string {
  return join(root, "preset-overrides.tsv");
}

function qualificationFile(): string {
  return join(root, "qualification-overrides.tsv");
}

function benchHistoryFile(): string {
  return join(runtimeDir, "llama-bench-history.tsv");
}

function writeLines(file: string, lines: readonly string[]): void {
  writeFileSync(file, lines.length === 0 ? "" : `${lines.join("\n")}\n`, "utf8");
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
  writeLines(presetFile(), lines);
}

function writeQualificationRows(lines: readonly string[]): void {
  writeLines(qualificationFile(), lines);
}

function writeBenchHistoryRows(lines: readonly string[]): void {
  writeLines(benchHistoryFile(), lines);
}

function currentValues(
  seed: CurrentBenchSeed,
): Omit<BenchHistoryRow, "kind" | "qualificationStage"> {
  return {
    updated_at: seed.updated_at,
    machine: seed.machine ?? "macbook-pro-48g",
    rel: seed.rel,
    mode: seed.mode ?? "text",
    ctx: seed.ctx ?? "8192",
    build: seed.build ?? "b4900",
    profile: seed.profile ?? "gen=41.7 prompt=288.4",
    gen_ts: seed.gen_ts ?? "41.7",
    prompt_ts: seed.prompt_ts ?? "288.4",
    launch_args: seed.launch_args ?? "--np 1",
  };
}

function currentRow(seed: CurrentBenchSeed): string {
  const values = currentValues(seed);
  return [
    values.updated_at,
    values.machine,
    values.rel,
    values.mode,
    values.ctx,
    values.build,
    values.profile,
    values.gen_ts,
    values.prompt_ts,
    values.launch_args,
  ].join("\t");
}

function expectedCurrentRow(seed: CurrentBenchSeed): BenchHistoryRow {
  return { ...currentValues(seed), kind: "current" };
}

function legacyRow(updatedAt: string, rel: string): string {
  return [updatedAt, rel, "gen=9.9 prompt=50.0", "9.9", "50.0", "--np 1"].join("\t");
}

function expectedLegacyRow(updatedAt: string, rel: string): BenchHistoryRow {
  return {
    updated_at: updatedAt,
    machine: "legacy",
    rel,
    mode: "legacy",
    ctx: "legacy",
    build: "legacy",
    profile: "gen=9.9 prompt=50.0",
    gen_ts: "9.9",
    prompt_ts: "50.0",
    launch_args: "--np 1",
    kind: "legacy",
  };
}

function promotionRow(profile: string, preset: string, rel: string): PromotionRow {
  return { profile, preset, rel, updated_at: UPDATED_AT };
}

async function runOperatorTool(
  name: string,
  toolArguments: Record<string, unknown> = {},
): Promise<unknown> {
  const caller = router.createCaller({});
  const res = await caller.operatorRunTool({
    name,
    arguments: toolArguments,
    dryRun: false,
  });
  expect(res.ok).toBe(true);
  return res.result;
}

async function runPromotions(): Promise<PromotionRow[]> {
  return (await runOperatorTool(PROMOTIONS_TOOL)) as PromotionRow[];
}

async function runBenchHistory(
  toolArguments: Record<string, unknown> = {},
): Promise<BenchHistoryRow[]> {
  return (await runOperatorTool(BENCH_HISTORY_TOOL, toolArguments)) as BenchHistoryRow[];
}

describe("Ops Chat qualification stages", () => {
  test("fixture guard: BUILTIN_CATALOG marks EXP_REL experimental", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);

    expect(entry).toBeDefined();
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("R1: promotions.list flags degraded and experimental rows in file order", async () => {
    writePresetRows([
      presetLine("macbook-pro-48g", "best", "acme/deg.gguf"),
      presetLine("macbook-pro-48g", "fast", EXP_REL),
    ]);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const rows = await runPromotions();

    expect(rows).toEqual([
      {
        ...promotionRow("macbook-pro-48g", "best", "acme/deg.gguf"),
        qualificationStage: "degraded",
      },
      { ...promotionRow("macbook-pro-48g", "fast", EXP_REL), qualificationStage: "experimental" },
    ]);
  });

  test("R2: promotions.list pins validated over applied and catalog stages", async () => {
    writePresetRows([
      presetLine("macbook-pro-48g", "best", EXP_REL),
      presetLine("macbook-pro-48g", "fast", "acme/applied.gguf"),
    ]);
    writeQualificationRows([
      qualificationLine(EXP_REL, "applied", "degraded"),
      qualificationLine(EXP_REL, "pin", "validated"),
      qualificationLine("acme/applied.gguf", "applied", "degraded"),
    ]);

    const rows = await runPromotions();

    expect(rows).toEqual([
      promotionRow("macbook-pro-48g", "best", EXP_REL),
      {
        ...promotionRow("macbook-pro-48g", "fast", "acme/applied.gguf"),
        qualificationStage: "degraded",
      },
    ]);
    expect(rows[0] !== undefined && "qualificationStage" in rows[0]).toBe(false);
  });

  test("R3: bench.history flags current degraded and builtin experimental rows", async () => {
    const degradedSeed = {
      updated_at: "2026-01-01T00:00:00Z",
      rel: "acme/deg.gguf",
    } satisfies CurrentBenchSeed;
    const experimentalSeed = {
      updated_at: "2026-01-02T00:00:00Z",
      rel: EXP_REL,
    } satisfies CurrentBenchSeed;
    writeBenchHistoryRows([currentRow(degradedSeed), currentRow(experimentalSeed)]);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const rows = await runBenchHistory();

    expect(rows).toEqual([
      { ...expectedCurrentRow(degradedSeed), qualificationStage: "degraded" },
      { ...expectedCurrentRow(experimentalSeed), qualificationStage: "experimental" },
    ]);
  });

  test("R4: bench.history flags a legacy row pinned degraded", async () => {
    writeBenchHistoryRows([legacyRow(UPDATED_AT, "acme/deg.gguf")]);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const rows = await runBenchHistory();

    expect(rows).toEqual([
      { ...expectedLegacyRow(UPDATED_AT, "acme/deg.gguf"), qualificationStage: "degraded" },
    ]);
  });

  test("R5: bench.history keeps rel filter and limit while flagging the row", async () => {
    const olderMatch = {
      updated_at: "2026-01-01T00:00:00Z",
      rel: "acme/deg.gguf",
      gen_ts: "40.0",
      prompt_ts: "280.0",
    } satisfies CurrentBenchSeed;
    const newestMatch = {
      updated_at: "2026-01-02T00:00:00Z",
      rel: "acme/deg.gguf",
      gen_ts: "41.7",
      prompt_ts: "288.4",
    } satisfies CurrentBenchSeed;
    writeBenchHistoryRows([
      currentRow(olderMatch),
      currentRow({
        updated_at: "2026-01-03T00:00:00Z",
        rel: "acme/other.gguf",
      }),
      currentRow(newestMatch),
    ]);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const rows = await runBenchHistory({ rel: "acme/deg.gguf", limit: 1 });

    expect(rows).toEqual([{ ...expectedCurrentRow(newestMatch), qualificationStage: "degraded" }]);
  });

  test("G1: plain, validated, and production promotions stay byte-identical", async () => {
    writePresetRows([
      presetLine("macbook-pro-48g", "best", "acme/plain.gguf"),
      presetLine("macbook-pro-48g", "fast", "acme/validated.gguf"),
      presetLine("balanced", "best", "acme/production.gguf"),
    ]);
    writeQualificationRows([
      qualificationLine("acme/validated.gguf", "pin", "validated"),
      qualificationLine("acme/production.gguf", "pin", "production"),
    ]);
    const caller = router.createCaller({});
    const expected = await caller.promotions();

    const rows = await runPromotions();

    expect(JSON.stringify(rows)).toBe(JSON.stringify(expected));
    for (const row of rows) {
      expect("qualificationStage" in row).toBe(false);
    }
  });

  test("G1: plain, validated, and production bench rows stay byte-identical", async () => {
    writeBenchHistoryRows([
      currentRow({ updated_at: "2026-01-01T00:00:00Z", rel: "acme/plain.gguf" }),
      currentRow({ updated_at: "2026-01-02T00:00:00Z", rel: "acme/validated.gguf" }),
      currentRow({ updated_at: "2026-01-03T00:00:00Z", rel: "acme/production.gguf" }),
    ]);
    writeQualificationRows([
      qualificationLine("acme/validated.gguf", "pin", "validated"),
      qualificationLine("acme/production.gguf", "pin", "production"),
    ]);
    const caller = router.createCaller({});
    const expected = await caller.benchHistory({});

    const rows = await runBenchHistory();

    expect(JSON.stringify(rows)).toBe(JSON.stringify(expected));
    for (const row of rows) {
      expect("qualificationStage" in row).toBe(false);
    }
  });

  test("G2: missing preset-overrides and bench-history files return empty arrays", async () => {
    expect(await runPromotions()).toEqual([]);
    expect(await runBenchHistory()).toEqual([]);
  });

  test("G2: an empty preset-overrides file returns an empty array", async () => {
    writePresetRows([]);

    expect(await runPromotions()).toEqual([]);
  });

  test("G3: promotions.list dispatch with no flagged rels equals caller.promotions", async () => {
    writePresetRows([
      presetLine("macbook-pro-48g", "best", "acme/plain.gguf"),
      presetLine("macbook-pro-48g", "fast", "acme/validated.gguf"),
    ]);
    writeQualificationRows([qualificationLine("acme/validated.gguf", "pin", "validated")]);
    const caller = router.createCaller({});
    const expected = await caller.promotions();

    const rows = await runPromotions();

    expect(rows).toEqual(expected);
  });
});
