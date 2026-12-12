// Part of #521: reusing an eval perf run id for the same model is refused.

import type { EngineVersionInfo, EvalProvenance, MetricValue, PerfRunRow } from "@llamactl/eval";

import { insertPerfRun, listPerfRuns } from "@llamactl/eval";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EvalPerfLaunchDeps } from "../src/commands/eval-perf-launch.js";

import * as evalCmd from "../src/commands/eval.js";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams, isPlainRecord } from "./helpers.js";

const { runEval } = evalCmd;

const LOOPBACK_URL = "http://127.0.0.1:8080";
const STARTED_AT = "2026-01-01T00:00:00.000Z";
const ENV_KEYS = [
  "DEV_STORAGE",
  "LLAMA_CPP_MODELS",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMA_CPP_ROOT",
  "LLAMACTL_TEST_PROFILE",
] as const;

interface EvalPerfProvenanceReaders {
  sha256File(path: string): string | Promise<string>;
  engineVersion(binaryPath: string): EngineVersionInfo | Promise<EngineVersionInfo>;
  hostname(): string;
}

interface EvalPerfTestSeams {
  runPerfSuite?: (db: Database, opts: unknown) => Promise<unknown>;
  fetchImpl?: typeof fetch;
  provenanceReaders?: EvalPerfProvenanceReaders;
  platform?: NodeJS.Platform;
  clock?: { now(): number };
  launch?: EvalPerfLaunchDeps;
}

interface RunCall {
  db: Database;
  opts: unknown;
}

let tmp = "";
let binPath = "";
let ggufPath = "";
let savedEnv: Record<string, string | undefined> = {};

function perfSeams(): (seams: EvalPerfTestSeams) => void {
  const setSeams = Reflect.get(evalCmd, "__setEvalPerfTestSeams") as unknown;
  expect(typeof setSeams).toBe("function");
  return setSeams as (seams: EvalPerfTestSeams) => void;
}

function perfArgv(dbPath: string, args: readonly string[]): string[] {
  return ["perf", "--db", dbPath, "--suite", "perf-quick", "--run-id", "r1", ...args];
}

function baseArgv(dbPath: string, extra: readonly string[] = []): string[] {
  return perfArgv(dbPath, [
    "--url",
    LOOPBACK_URL,
    "--engine",
    "llamacpp",
    "--model",
    "m",
    ...extra,
  ]);
}

function provenance(host: string): EvalProvenance {
  return {
    engine: "llamacpp",
    engine_version: "b9000",
    engine_commit: "abc1234",
    binary_sha256: "a".repeat(64),
    gguf_sha256: "b".repeat(64),
    hf_revision: "c".repeat(40),
    quant: "Q4_K_M",
    ctx: 32768,
    flags: ["-ngl", "99"],
    host,
    unavailable: {},
  };
}

function perfRow(
  modelName: string,
  metricName: string,
  metric: MetricValue,
  host: string,
): PerfRunRow {
  return {
    run_id: "r1",
    model_name: modelName,
    suite_name: "perf",
    metric_name: metricName,
    metric,
    provenance: provenance(host),
    started_at: STARTED_AT,
    host_machine: host,
  };
}

function seedPerfRow(dbPath: string, row: PerfRunRow): void {
  const db = new Database(dbPath);
  try {
    insertPerfRun(db, row);
  } finally {
    db.close();
  }
}

function readPerfRows(
  dbPath: string,
  filter: { run_id?: string; model_name?: string },
): PerfRunRow[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return listPerfRuns(db, filter);
  } finally {
    db.close();
  }
}

function inputUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function engineFetchWith(
  servedIds: readonly string[],
  other: (url: string) => Promise<Response>,
): typeof fetch {
  const fetchImpl = (input: string | URL | Request): Promise<Response> => {
    const url = inputUrl(input);
    if (url.endsWith("/v1/models")) {
      return Promise.resolve(
        Response.json({ object: "list", data: servedIds.map((id) => ({ id })) }),
      );
    }
    return other(url);
  };
  return fetchImpl as typeof fetch;
}

function fakeEngineFetch(servedIds: readonly string[]): typeof fetch {
  return engineFetchWith(servedIds, (url) =>
    Promise.reject(new Error(`unexpected engine request: ${url}`)),
  );
}

function refusingFetch(): typeof fetch {
  const fetchImpl = (_input: string | URL | Request): Promise<Response> =>
    Promise.reject(new TypeError("connection refused"));
  return fetchImpl as typeof fetch;
}

function provenanceFakes(): {
  readers: EvalPerfProvenanceReaders;
  sha256Calls: string[];
} {
  const sha256Calls: string[] = [];
  const readers: EvalPerfProvenanceReaders = {
    sha256File: (path: string): string => {
      sha256Calls.push(path);
      return "ab".repeat(32);
    },
    engineVersion: (): EngineVersionInfo => ({ version: "b9000", commit: "abc1234" }),
    hostname: (): string => "runner-host",
  };
  return { readers, sha256Calls };
}

function insertingRunPerfSuite(metricValue: number): {
  runPerfSuite: (db: Database, opts: unknown) => Promise<unknown>;
  calls: RunCall[];
} {
  const calls: RunCall[] = [];
  const runPerfSuite = (db: Database, opts: unknown): Promise<unknown> => {
    calls.push({ db, opts });
    insertPerfRun(
      db,
      perfRow("m", "decode_tps", { value: metricValue, status: "ok" }, "runner-host"),
    );
    return Promise.resolve([]);
  };
  return { runPerfSuite, calls };
}

function loadCallingRunPerfSuite(
  calls: RunCall[],
): (db: Database, opts: unknown) => Promise<unknown> {
  return async (db: Database, opts: unknown): Promise<unknown> => {
    calls.push({ db, opts });
    if (!isPlainRecord(opts)) throw new Error("expected runPerfSuite opts to be a record");
    const load: unknown = opts["load"];
    if (!isPlainRecord(load)) throw new Error("expected opts.load to be a record");
    const cold: unknown = load["cold"];
    if (typeof cold !== "function") throw new Error("expected opts.load.cold to be a function");
    await (cold as () => Promise<void>)();
    return [];
  };
}

function expectSeededRow(
  dbPath: string,
  filter: { run_id: string; model_name?: string },
  metric: MetricValue,
  host: string,
): void {
  const rows = readPerfRows(dbPath, filter);
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (row === undefined) throw new Error("expected the seeded row to remain");
  expect(row.metric).toEqual(metric);
  expect(row.provenance.host).toBe(host);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-eval-perf-run-id-reuse-"));
  binPath = join(tmp, "llama-server");
  ggufPath = join(tmp, "m.gguf");
  writeFileSync(binPath, "fake llama-server", "utf8");
  writeFileSync(ggufPath, "fake gguf", "utf8");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["DEV_STORAGE"] = tmp;
  process.env["LLAMA_CPP_MODELS"] = join(tmp, "models");
  process.env["LLAMACTL_RESIDENCY_STORE"] = join(tmp, "residency", "operations.sqlite");
  Reflect.deleteProperty(process.env, "LLAMA_CPP_ROOT");
  Reflect.deleteProperty(process.env, "LLAMACTL_TEST_PROFILE");
});

afterEach(() => {
  const resetSeams = Reflect.get(evalCmd, "__resetEvalPerfTestSeams") as unknown;
  if (typeof resetSeams === "function") (resetSeams as () => void)();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("#521 eval perf run id reuse", () => {
  test("same run id and same model is refused before provenance or the suite", async () => {
    const dbPath = join(tmp, "perf.sqlite");
    seedPerfRow(dbPath, perfRow("m", "decode_tps", { value: 12.5, status: "ok" }, "seeded-host"));
    const prov = provenanceFakes();
    const run = insertingRunPerfSuite(7);
    perfSeams()({
      platform: "darwin",
      fetchImpl: fakeEngineFetch(["m"]),
      provenanceReaders: prov.readers,
      runPerfSuite: run.runPerfSuite,
      clock: { now: () => 0 },
    });

    const { result, stdout, stderr } = await captureProcessStreams(() =>
      runEval(baseArgv(dbPath, ["--gguf", ggufPath])),
    );

    expect(result).toBe(1);
    expect(stderr).toBe(
      `eval perf: run 'r1' already has perf rows for model 'm' in ${dbPath}; pass a new --run-id\n`,
    );
    expect(run.calls).toHaveLength(0);
    expect(prov.sha256Calls).toEqual([]);
    expectSeededRow(dbPath, { run_id: "r1" }, { value: 12.5, status: "ok" }, "seeded-host");
    expect(stdout).not.toContain("run_id: r1");
  });

  test("the same refusal applies under --launch before any boot", async () => {
    const dbPath = join(tmp, "perf.sqlite");
    seedPerfRow(dbPath, perfRow("m", "decode_tps", { value: 12.5, status: "ok" }, "seeded-host"));
    const prov = provenanceFakes();
    let ensureCalls = 0;
    const launch: EvalPerfLaunchDeps = {
      ensure: () => {
        ensureCalls += 1;
        return Promise.resolve({ owned: true, proc: null });
      },
      teardown: () => Promise.resolve(),
    };
    const runCalls: RunCall[] = [];
    perfSeams()({
      platform: "darwin",
      fetchImpl: refusingFetch(),
      provenanceReaders: prov.readers,
      runPerfSuite: loadCallingRunPerfSuite(runCalls),
      clock: { now: () => 0 },
      launch,
    });

    const { result, stderr } = await captureProcessStreams(() =>
      runEval(baseArgv(dbPath, ["--binary", binPath, "--gguf", ggufPath, "--launch"])),
    );

    expect(result).toBe(1);
    expect(stderr).toBe(
      `eval perf: run 'r1' already has perf rows for model 'm' in ${dbPath}; pass a new --run-id\n`,
    );
    expect(ensureCalls).toBe(0);
    expect(runCalls).toHaveLength(0);
    expect(prov.sha256Calls).toEqual([]);
    expectSeededRow(dbPath, { run_id: "r1" }, { value: 12.5, status: "ok" }, "seeded-host");
  });

  test("another model's rows under the same run id are kept and not printed", async () => {
    const dbPath = join(tmp, "perf.sqlite");
    seedPerfRow(
      dbPath,
      perfRow(
        "other",
        "ttft_ms",
        { value: null, status: "unavailable", reason: "seeded-other-model-marker" },
        "seeded-host",
      ),
    );
    const prov = provenanceFakes();
    const run = insertingRunPerfSuite(7);
    perfSeams()({
      platform: "darwin",
      fetchImpl: fakeEngineFetch(["m"]),
      provenanceReaders: prov.readers,
      runPerfSuite: run.runPerfSuite,
      clock: { now: () => 0 },
    });

    const { result, stdout } = await captureProcessStreams(() => runEval(baseArgv(dbPath)));

    expect(result).toBe(0);
    expect(stdout).toContain("run_id: r1");
    expect(stdout).toContain("| decode_tps | ok | 7 |");
    expect(stdout).not.toContain("seeded-other-model-marker");
    expectSeededRow(
      dbPath,
      { run_id: "r1", model_name: "other" },
      { value: null, status: "unavailable", reason: "seeded-other-model-marker" },
      "seeded-host",
    );
  });

  test("guard: with no db file present the run proceeds and creates the store", async () => {
    const dbPath = join(tmp, "perf.sqlite");
    expect(existsSync(dbPath)).toBe(false);
    const run = insertingRunPerfSuite(7);
    perfSeams()({
      platform: "darwin",
      fetchImpl: fakeEngineFetch(["m"]),
      provenanceReaders: provenanceFakes().readers,
      runPerfSuite: run.runPerfSuite,
      clock: { now: () => 0 },
    });

    const { result, stderr } = await captureProcessStreams(() => runEval(baseArgv(dbPath)));

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(run.calls).toHaveLength(1);
    expect(existsSync(dbPath)).toBe(true);
  });

  test("guard: a db file without a perf_runs table proceeds", async () => {
    const dbPath = join(tmp, "perf.sqlite");
    writeFileSync(dbPath, "", "utf8");
    const run = insertingRunPerfSuite(7);
    perfSeams()({
      platform: "darwin",
      fetchImpl: fakeEngineFetch(["m"]),
      provenanceReaders: provenanceFakes().readers,
      runPerfSuite: run.runPerfSuite,
      clock: { now: () => 0 },
    });

    const { result, stderr } = await captureProcessStreams(() => runEval(baseArgv(dbPath)));

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(run.calls).toHaveLength(1);
    expectSeededRow(
      dbPath,
      { run_id: "r1", model_name: "m" },
      { value: 7, status: "ok" },
      "runner-host",
    );
  });
});
