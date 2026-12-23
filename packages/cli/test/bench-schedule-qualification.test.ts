// Part of #518
import { qualificationOverrides } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runBenchSchedule } from "../src/commands/bench-schedule.js";
import * as benchCmd from "../src/commands/bench.js";
import { resetGlobals } from "../src/dispatcher.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { isPlainRecord, parseJsonArray, parseJsonRecord, requireRecord } from "./helpers.js";

interface ScheduleShape {
  id: string;
  node: string;
  rel: string;
  mode: string;
  intervalSeconds: number;
  enabled: boolean;
  lastRunAt: string | null;
  lastError: string | null;
  kind?: "preset" | "suite";
  suite?: string;
}

interface RecentEntry {
  ts: string;
  id: string;
  rel: string;
  node: string;
  ok: boolean;
  message?: string;
}

interface LoopStatusShape {
  running: boolean;
  tickIntervalMs: number;
  lastTickAt: string | null;
  nextTickAt: string | null;
  inflight: boolean;
  recent: RecentEntry[];
}

interface BenchScheduleCaller {
  benchScheduleList: () => Promise<ScheduleShape[]>;
  benchScheduleAdd: (input: {
    id: string;
    node: string;
    rel: string;
    mode?: string;
    intervalSeconds: number;
    kind?: "preset" | "suite";
    suite?: string;
  }) => Promise<ScheduleShape[]>;
  benchScheduleRemove: (input: { id: string }) => Promise<ScheduleShape[]>;
  benchScheduleToggle: (input: { id: string; enabled: boolean }) => Promise<ScheduleShape[]>;
  benchSchedulerStatus: () => Promise<LoopStatusShape>;
  benchSchedulerStart: (input?: { tickIntervalSeconds?: number }) => Promise<LoopStatusShape>;
  benchSchedulerStop: () => Promise<LoopStatusShape>;
  benchSchedulerKick: () => Promise<LoopStatusShape>;
}

interface BenchScheduleSeams {
  caller: BenchScheduleCaller;
  waitForShutdown?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";
const UNMAPPED = "org/repo/a.gguf";
const LOOP_LINE = "loop: not running in this process (start it with `llamactl bench schedule run`)";

let tmp = "";
let stdoutText = "";
let stderrText = "";
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);
const originalConfigEnv = process.env["LLAMACTL_CONFIG"];
const originalRuntimeDirEnv = process.env["LOCAL_AI_RUNTIME_DIR"];
const originalQualificationOverridesEnv = process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"];
const originalCustomCatalogEnv = process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"];

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-bench-schedule-518-"));
  stdoutText = "";
  stderrText = "";
  process.stdout.write = (chunk: string | Uint8Array): true => {
    stdoutText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  process.stderr.write = (chunk: string | Uint8Array): true => {
    stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  process.env["LOCAL_AI_RUNTIME_DIR"] = tmp;
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = join(tmp, "qualification-overrides.tsv");
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmp, "curated-models.tsv");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "kubeconfig");
  resetGlobals();
});

afterEach(() => {
  process.stdout.write = originalStdoutWrite;
  process.stderr.write = originalStderrWrite;
  restoreEnv("LLAMACTL_CONFIG", originalConfigEnv);
  restoreEnv("LOCAL_AI_RUNTIME_DIR", originalRuntimeDirEnv);
  restoreEnv("LOCAL_AI_QUALIFICATION_OVERRIDES_FILE", originalQualificationOverridesEnv);
  restoreEnv("LOCAL_AI_CUSTOM_CATALOG_FILE", originalCustomCatalogEnv);
  resetBenchScheduleSeams();
  resetGlobals();
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

function loopStatus(): LoopStatusShape {
  return {
    running: false,
    tickIntervalMs: 60_000,
    lastTickAt: null,
    nextTickAt: null,
    inflight: false,
    recent: [],
  };
}

function storedRow(id: string, rel: string): ScheduleShape {
  return {
    id,
    node: "gpu1",
    rel,
    mode: "auto",
    intervalSeconds: 86_400,
    enabled: true,
    lastRunAt: null,
    lastError: null,
  };
}

function threeRows(): ScheduleShape[] {
  return [storedRow("glm", GLM), storedRow("plain", PLAIN), storedRow("unmapped", UNMAPPED)];
}

function asRecord(row: ScheduleShape): Record<string, unknown> {
  return { ...row };
}

function threeRowRecords(): Record<string, unknown>[] {
  return threeRows().map(asRecord);
}

function unmappedRows(): ScheduleShape[] {
  return [
    { ...storedRow("u1", UNMAPPED), node: "n1" },
    { ...storedRow("u2", UNMAPPED), node: "n2" },
  ];
}

function setBenchScheduleSeams(seams: BenchScheduleSeams): void {
  const fn: unknown = Reflect.get(benchCmd, "__setBenchScheduleTestSeams");
  expect(typeof fn).toBe("function");
  if (typeof fn !== "function") throw new Error("unreachable: seam setter missing");
  (fn as (seams: BenchScheduleSeams) => void)(seams);
}

function resetBenchScheduleSeams(): void {
  const fn: unknown = Reflect.get(benchCmd, "__resetBenchScheduleTestSeams");
  if (typeof fn === "function") (fn as () => void)();
}

function installFakeCaller(schedules: ScheduleShape[]): void {
  const caller: BenchScheduleCaller = {
    benchScheduleList: () => Promise.resolve(schedules),
    benchScheduleAdd: () => Promise.resolve(schedules),
    benchScheduleRemove: () => Promise.resolve(schedules),
    benchScheduleToggle: () => Promise.resolve(schedules),
    benchSchedulerStatus: () => Promise.resolve(loopStatus()),
    benchSchedulerStart: () => Promise.resolve(loopStatus()),
    benchSchedulerStop: () => Promise.resolve(loopStatus()),
    benchSchedulerKick: () => Promise.resolve(loopStatus()),
  };
  setBenchScheduleSeams({ caller });
}

async function runSchedule(args: readonly string[]): Promise<number> {
  stdoutText = "";
  stderrText = "";
  return await runBenchSchedule([...args]);
}

function stdoutLines(): string[] {
  return stdoutText.split("\n");
}

function rowLine(id: string): string {
  const line = stdoutLines().find((candidate) => candidate.startsWith(id));
  expect(line, `missing row ${id}`).toBeDefined();
  return line ?? "";
}

function rowById(rows: unknown[], id: string): Record<string, unknown> {
  const found = rows.filter(isPlainRecord).find((row) => row["id"] === id);
  expect(found, `missing row ${id}`).toBeDefined();
  return requireRecord(found);
}

function parsedRows(): Record<string, unknown>[] {
  return parseJsonArray(stdoutText).map((row) => requireRecord(row));
}

function expectTextSuffix(id: string, stage: "degraded" | "experimental"): void {
  expect(rowLine(id).endsWith(`  qualification=${stage}`)).toBe(true);
}

function expectNoTextFlag(id: string): void {
  expect(rowLine(id)).not.toContain("qualification=");
}

function writePin(rel: string, stage: "candidate" | "degraded" | "production" | "validated"): void {
  qualificationOverrides.writeQualificationOverride(join(tmp, "qualification-overrides.tsv"), {
    rel,
    action: "pin",
    stage,
    author: "t",
    reason: "t",
  });
}

describe("llamactl bench schedule qualification flags (#518)", () => {
  test("R1: list text flags experimental and degraded rows only", async () => {
    writePin(PLAIN, "degraded");
    installFakeCaller(threeRows());

    const code = await runSchedule(["list"]);

    expect(code).toBe(0);
    const header = stdoutLines()[0] ?? "";
    expect(header.startsWith("ID")).toBe(true);
    expect(header).toContain("REL");
    expect(header).toContain("LAST_ERROR");
    expectTextSuffix("glm", "experimental");
    expectTextSuffix("plain", "degraded");
    expectNoTextFlag("unmapped");
  });

  test("R2: list json adds qualificationStage only to flagged rows", async () => {
    writePin(PLAIN, "degraded");
    installFakeCaller(threeRows());

    const code = await runSchedule(["list", "--json"]);

    expect(code).toBe(0);
    const rows = parsedRows();
    expect(rowById(rows, "glm")["qualificationStage"]).toBe("experimental");
    expect(rowById(rows, "plain")["qualificationStage"]).toBe("degraded");
    expect(rowById(rows, "unmapped")).toEqual(asRecord(storedRow("unmapped", UNMAPPED)));
  });

  test("R3: status text flags schedule rows and keeps the loop line", async () => {
    writePin(PLAIN, "degraded");
    const schedules = threeRows();
    installFakeCaller(schedules);

    const code = await runSchedule(["status"]);

    expect(code).toBe(0);
    expectTextSuffix("glm", "experimental");
    expectTextSuffix("plain", "degraded");
    expect(stdoutLines()[schedules.length + 1]).toBe(LOOP_LINE);
  });

  test("R4: status json adds qualificationStage only to flagged schedules", async () => {
    writePin(PLAIN, "degraded");
    installFakeCaller(threeRows());

    const code = await runSchedule(["status", "--json"]);

    expect(code).toBe(0);
    const parsed = parseJsonRecord(stdoutText);
    const rowsValue = parsed["schedules"];
    expect(Array.isArray(rowsValue)).toBe(true);
    const rows = Array.isArray(rowsValue) ? rowsValue : [];
    expect(rowById(rows, "glm")).toEqual({
      ...storedRow("glm", GLM),
      qualificationStage: "experimental",
    });
    expect(rowById(rows, "plain")).toEqual({
      ...storedRow("plain", PLAIN),
      qualificationStage: "degraded",
    });
    expect(rowById(rows, "unmapped")).toEqual(asRecord(storedRow("unmapped", UNMAPPED)));
    expect(parsed["loop"]).toEqual(loopStatus());
  });

  test("G1: ladder pins override catalog stages without adding flags", async () => {
    writePin(GLM, "validated");
    installFakeCaller(threeRows());

    expect(await runSchedule(["list"])).toBe(0);
    expectNoTextFlag("glm");
    expectNoTextFlag("plain");

    expect(await runSchedule(["list", "--json"])).toBe(0);
    expect(parsedRows()).toEqual(threeRowRecords());

    for (const stage of ["candidate", "production"] as const) {
      writePin(PLAIN, stage);
      expect(await runSchedule(["list"])).toBe(0);
      expectNoTextFlag("glm");
      expectNoTextFlag("plain");
      expect(await runSchedule(["list", "--json"])).toBe(0);
      expect(parsedRows()).toEqual(threeRowRecords());
    }
  });

  test("G2: unmapped-only text and json output stay byte-identical", async () => {
    const schedules = unmappedRows();
    installFakeCaller(schedules);

    expect(await runSchedule(["list"])).toBe(0);
    expect(stdoutText).toBe(
      [
        "ID  NODE  REL              MODE  KIND    DECLARED  EVERY  STATE    LAST_RUN  LAST_ERROR",
        "u1  n1    org/repo/a.gguf  auto  preset  -         86400  enabled  -         -",
        "u2  n2    org/repo/a.gguf  auto  preset  -         86400  enabled  -         -",
        "",
      ].join("\n"),
    );

    expect(await runSchedule(["list", "--json"])).toBe(0);
    expect(stdoutText).toBe(`${JSON.stringify(schedules, null, 2)}\n`);
  });

  test("G3: an empty store keeps the existing text and json output", async () => {
    installFakeCaller([]);

    expect(await runSchedule(["list"])).toBe(0);
    expect(stdoutText).toBe("No bench schedules\n");

    expect(await runSchedule(["list", "--json"])).toBe(0);
    expect(stdoutText).toBe("[]\n");
  });
});
