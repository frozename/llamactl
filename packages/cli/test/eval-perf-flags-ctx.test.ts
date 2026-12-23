// Part of #521

import type { BootResult, EngineVersionInfo, ModelSpec } from "@llamactl/eval";
import type { Database } from "bun:sqlite";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as evalCmd from "../src/commands/eval.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams, isPlainRecord } from "./helpers.js";

const { runEval } = evalCmd;

const LOOPBACK_URL = "http://127.0.0.1:18080";
const GENERIC_CTX_UNAVAILABLE = "no positive integer context size supplied";
const LAUNCH_CTX_REFUSAL =
  "--ctx cannot be combined with --launch; the launched engine's context size comes from --ctx-size/-c in --flags";
const ENV_KEYS = ["DEV_STORAGE", "LLAMA_CPP_MODELS", "LLAMACTL_RESIDENCY_STORE"] as const;

interface EvalPerfProvenanceReaders {
  sha256File(path: string): string | Promise<string>;
  engineVersion(binaryPath: string): EngineVersionInfo | Promise<EngineVersionInfo>;
  hostname(): string;
}

interface LaunchSeam {
  ensure(spec: ModelSpec): Promise<BootResult>;
  teardown(boot: BootResult): Promise<void>;
}

interface EvalPerfTestSeams {
  runPerfSuite?: (db: Database, opts: unknown) => Promise<unknown>;
  fetchImpl?: typeof fetch;
  provenanceReaders?: EvalPerfProvenanceReaders;
  platform?: NodeJS.Platform;
  launch?: LaunchSeam;
}

interface RunCall {
  db: Database;
  opts: unknown;
}

function perfSeams(): (seams: EvalPerfTestSeams) => void {
  const setSeams = Reflect.get(evalCmd, "__setEvalPerfTestSeams") as unknown;
  expect(typeof setSeams).toBe("function");
  return setSeams as (seams: EvalPerfTestSeams) => void;
}

function fakeRunPerfSuite(): {
  runPerfSuite: (db: Database, opts: unknown) => Promise<unknown>;
  calls: RunCall[];
} {
  const calls: RunCall[] = [];
  const runPerfSuite = (db: Database, opts: unknown): Promise<unknown> => {
    calls.push({ db, opts });
    return Promise.resolve([]);
  };
  return { runPerfSuite, calls };
}

function runOpts(call: RunCall | undefined): Record<string, unknown> {
  if (call === undefined) throw new Error("expected a recorded runPerfSuite call");
  if (!isPlainRecord(call.opts)) throw new Error("expected runPerfSuite opts to be a record");
  return call.opts;
}

function recordField(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value: unknown = record[key];
  if (!isPlainRecord(value)) throw new Error(`expected opts.${key} to be a record`);
  return value;
}

function runRecords(call: RunCall | undefined): {
  opts: Record<string, unknown>;
  provenance: Record<string, unknown>;
  unavailable: Record<string, unknown>;
} {
  const opts = runOpts(call);
  const provenance = recordField(opts, "provenance");
  const unavailable = recordField(provenance, "unavailable");
  return { opts, provenance, unavailable };
}

function provenanceFakes(): EvalPerfProvenanceReaders {
  return {
    sha256File: (path: string): string => {
      throw new Error(`unexpected sha256File read: ${path}`);
    },
    engineVersion: (_binaryPath: string): EngineVersionInfo => ({
      version: "b9000",
      commit: "abc1234",
    }),
    hostname: (): string => "h1",
  };
}

function countingEngineFetch(): { fetchImpl: typeof fetch; count: () => number } {
  let count = 0;
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    count += 1;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method =
      typeof init?.method === "string"
        ? init.method
        : input instanceof Request
          ? input.method
          : "GET";
    if (method === "GET" && url.endsWith("/v1/models")) {
      return Promise.resolve(
        Response.json({
          object: "list",
          data: [{ id: "m" }, { id: "other" }],
        }),
      );
    }
    return Promise.reject(new Error(`unexpected engine request: ${method} ${url}`));
  }) as typeof fetch;
  return {
    fetchImpl,
    count: (): number => count,
  };
}

function fakeLaunch(): {
  launch: LaunchSeam;
  ensureCount: () => number;
} {
  let ensureCount = 0;
  const launch: LaunchSeam = {
    ensure: (_spec: ModelSpec): Promise<BootResult> => {
      ensureCount += 1;
      return Promise.resolve({ owned: true, proc: null });
    },
    teardown: (_boot: BootResult): Promise<void> => Promise.resolve(),
  };
  return {
    launch,
    ensureCount: (): number => ensureCount,
  };
}

interface Harness {
  calls: RunCall[];
  fetchCount: () => number;
  launchEnsureCount: () => number;
}

function installSeams(): Harness {
  const run = fakeRunPerfSuite();
  const engine = countingEngineFetch();
  const launch = fakeLaunch();
  perfSeams()({
    platform: "darwin",
    fetchImpl: engine.fetchImpl,
    provenanceReaders: provenanceFakes(),
    runPerfSuite: run.runPerfSuite,
    launch: launch.launch,
  });
  return { calls: run.calls, fetchCount: engine.count, launchEnsureCount: launch.ensureCount };
}

function perfArgv(engine: string, tail: readonly string[] = []): string[] {
  return [
    "perf",
    "--url",
    LOOPBACK_URL,
    "--engine",
    engine,
    "--model",
    "m",
    "--db",
    join(tmp, "perf.sqlite"),
    "--run-id",
    "r1",
    ...tail,
  ];
}

function disagreementRefusal(ctx: number, declared: number): string {
  return `eval perf: --ctx ${String(ctx)} disagrees with the context size ${String(declared)} that --flags declares (--ctx-size/-c); pass one context size\n`;
}

async function expectCtxSuccess(
  argv: readonly string[],
  harness: Harness,
  ctx: number,
): Promise<void> {
  const { result } = await captureProcessStreams(() => runEval([...argv]));

  expect(result).toBe(0);
  expect(harness.calls).toHaveLength(1);
  const { opts, provenance } = runRecords(harness.calls[0]);
  expect(provenance["ctx"]).toBe(ctx);
  expect(opts["ctx"]).toBe(ctx);
}

let tmp = "";
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-eval-perf-flags-ctx-"));
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["DEV_STORAGE"] = tmp;
  process.env["LLAMA_CPP_MODELS"] = join(tmp, "models");
  process.env["LLAMACTL_RESIDENCY_STORE"] = join(tmp, "residency", "operations.sqlite");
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
});

test("R1: llamacpp refuses a --ctx that disagrees with --flags before engine contact", async () => {
  const harness = installSeams();

  const { result, stderr } = await captureProcessStreams(() =>
    runEval(perfArgv("llamacpp", ["--slots", "1", "--ctx", "4096", "--flags=-ngl 99 -c 8192"])),
  );

  expect(result).toBe(1);
  expect(stderr).toBe(disagreementRefusal(4096, 8192));
  expect(harness.calls).toHaveLength(0);
  expect(harness.fetchCount()).toBe(0);
});

test("R2: gufo refuses a --ctx that disagrees with --flags before engine contact", async () => {
  const harness = installSeams();

  const { result, stderr } = await captureProcessStreams(() =>
    runEval(perfArgv("gufo", ["--ctx", "16384", "--flags=--ctx-size=8192"])),
  );

  expect(result).toBe(1);
  expect(stderr).toBe(disagreementRefusal(16384, 8192));
  expect(harness.calls).toHaveLength(0);
  expect(harness.fetchCount()).toBe(0);
});

test("R3: without --ctx, a llamacpp --flags context fills provenance and suite ctx", async () => {
  const harness = installSeams();

  const { result } = await captureProcessStreams(() =>
    runEval(perfArgv("llamacpp", ["--slots", "1", "--flags=-ngl 99 -c 8192"])),
  );

  expect(result).toBe(0);
  expect(harness.calls).toHaveLength(1);
  const { opts, provenance, unavailable } = runRecords(harness.calls[0]);
  expect(provenance["ctx"]).toBe(8192);
  expect("ctx" in unavailable).toBe(false);
  expect(opts["ctx"]).toBe(8192);
});

test("R4: the last --flags context occurrence wins", async () => {
  const harness = installSeams();

  const { result } = await captureProcessStreams(() =>
    runEval(perfArgv("gufo", ["--flags=-c 4096 --ctx-size 16384"])),
  );

  expect(result).toBe(0);
  expect(harness.calls).toHaveLength(1);
  const { opts, provenance } = runRecords(harness.calls[0]);
  expect(provenance["ctx"]).toBe(16384);
  expect(opts["ctx"]).toBe(16384);
});

test("G1 guard: matching --ctx and llamacpp --flags context is accepted", async () => {
  const harness = installSeams();

  await expectCtxSuccess(
    perfArgv("llamacpp", ["--slots", "1", "--ctx", "8192", "--flags=-c 8192"]),
    harness,
    8192,
  );
});

test("G2 guard: omlx --flags are never parsed for a context size", async () => {
  const harness = installSeams();

  const { result } = await captureProcessStreams(() =>
    runEval(perfArgv("omlx", ["--flags=-c 8192"])),
  );

  expect(result).toBe(0);
  expect(harness.calls).toHaveLength(1);
  const { opts, provenance, unavailable } = runRecords(harness.calls[0]);
  expect(provenance["ctx"]).toBeNull();
  expect(unavailable["ctx"]).toBe(GENERIC_CTX_UNAVAILABLE);
  expect("ctx" in opts).toBe(false);
});

test("G3 guard: kapitsa --ctx wins without a --flags refusal", async () => {
  const harness = installSeams();

  await expectCtxSuccess(perfArgv("kapitsa", ["--ctx", "4096", "--flags=-c 8192"]), harness, 4096);
});

test("G4 guard: a non-positive --flags context is ignored", async () => {
  const harness = installSeams();

  await expectCtxSuccess(
    perfArgv("llamacpp", ["--slots", "1", "--ctx", "4096", "--flags=-c 0"]),
    harness,
    4096,
  );
});

test("G5 guard: --launch keeps its own --ctx refusal", async () => {
  const binaryPath = join(tmp, "llama-server");
  const ggufPath = join(tmp, "m.gguf");
  writeFileSync(binaryPath, "fake llama-server");
  writeFileSync(ggufPath, "fake gguf");
  const harness = installSeams();

  const { result, stderr } = await captureProcessStreams(() =>
    runEval(
      perfArgv("llamacpp", [
        "--binary",
        binaryPath,
        "--gguf",
        ggufPath,
        "--launch",
        "--ctx",
        "4096",
        "--flags=-c 8192",
      ]),
    ),
  );

  expect(result).toBe(1);
  expect(stderr).toContain(LAUNCH_CTX_REFUSAL);
  expect(stderr).not.toContain("disagrees with the context size");
  expect(harness.calls).toHaveLength(0);
  expect(harness.launchEnsureCount()).toBe(0);
});
