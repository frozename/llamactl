// RED pins for #521: with `--launch`, the served context size is declared by
// the launch flags rather than by `--ctx`. The suite must reuse that launch
// context for provenance and prefill sizing, and `--ctx` must be refused as a
// contradictory input. The harness is local to this file so the launch,
// engine fetch and provenance readers stay hermetic.

import type { BootResult, EngineVersionInfo, ModelSpec } from "@llamactl/eval";
import type { Database } from "bun:sqlite";
import type { ChildProcess } from "node:child_process";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as evalCmd from "../src/commands/eval.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams, isPlainRecord } from "./helpers.js";

const { runEval } = evalCmd;

const LOOPBACK_URL = "http://127.0.0.1:18080";
const ENV_KEYS = ["LLAMA_CPP_MODELS", "LLAMACTL_RESIDENCY_STORE"] as const;
const LAUNCH_CTX_UNAVAILABLE =
  "--launch flags declare no positive --ctx-size/-c; the launched llama-server picks its context size itself";
const CTX_REFUSAL =
  "--ctx cannot be combined with --launch; the launched engine's context size comes from --ctx-size/-c in --flags";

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
  launch?: LaunchSeam;
}

interface RunCall {
  db: Database;
  opts: unknown;
}

interface HarnessOptions {
  initiallyUp?: boolean;
  runPerfSuite?: (db: Database, opts: unknown) => Promise<unknown>;
}

interface LaunchHarness {
  ensureSpecs: ModelSpec[];
  ensureCount(): number;
  teardownCount(): number;
  fetchedUrls: string[];
}

interface PerfArgvOptions {
  dbPath: string;
  launch?: boolean;
  extra?: readonly string[];
}

let tmpDir = "";
let binPath = "";
let ggufPath = "";
let storePath = "";
let savedEnv: Record<string, string | undefined> = {};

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

function inputUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function sseCompletion(): Response {
  const payload = {
    choices: [{ text: "ok" }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
    timings: { prompt_n: 1, prompt_per_second: 900, predicted_n: 1, predicted_per_second: 50 },
  };
  return new Response(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function installHarness(options: HarnessOptions = {}): LaunchHarness {
  let up = options.initiallyUp ?? false;
  let ensureCount = 0;
  let teardownCount = 0;
  const ensureSpecs: ModelSpec[] = [];
  const fetchedUrls: string[] = [];

  const ensure = (spec: ModelSpec): Promise<BootResult> => {
    ensureSpecs.push(spec);
    ensureCount += 1;
    up = true;
    return Promise.resolve({ owned: true, proc: { pid: 4200 + ensureCount } as ChildProcess });
  };
  const teardown = (): Promise<void> => {
    teardownCount += 1;
    up = false;
    return Promise.resolve();
  };

  const fetchImpl = ((input: string | URL | Request): Promise<Response> => {
    const url = inputUrl(input);
    fetchedUrls.push(url);
    if (!up) return Promise.reject(new TypeError("connection refused"));
    if (url.endsWith("/health")) {
      return Promise.resolve(Response.json({ status: "ok" }, { status: 200 }));
    }
    if (url.endsWith("/v1/models")) {
      return Promise.resolve(Response.json({ object: "list", data: [{ id: "m" }] }));
    }
    if (url.endsWith("/props")) {
      return Promise.resolve(Response.json({ total_slots: 4 }));
    }
    if (url.endsWith("/v1/completions") || url.endsWith("/v1/chat/completions")) {
      return Promise.resolve(sseCompletion());
    }
    return Promise.resolve(new Response("engine unavailable", { status: 503 }));
  }) as typeof fetch;

  const seams: EvalPerfTestSeams = {
    fetchImpl,
    provenanceReaders: {
      sha256File: () => "ab".repeat(32),
      engineVersion: () => ({ version: "b9000", commit: "abc1234" }),
      hostname: () => "h1",
    },
    launch: { ensure, teardown },
    ...(options.runPerfSuite === undefined ? {} : { runPerfSuite: options.runPerfSuite }),
  };
  perfSeams()(seams);
  return {
    ensureSpecs,
    ensureCount: () => ensureCount,
    teardownCount: () => teardownCount,
    fetchedUrls,
  };
}

function perfArgv(opts: PerfArgvOptions): string[] {
  const args = [
    "perf",
    "--db",
    opts.dbPath,
    "--suite",
    "perf-quick",
    "--run-id",
    "r1",
    "--url",
    LOOPBACK_URL,
    "--engine",
    "llamacpp",
    "--model",
    "m",
    "--binary",
    binPath,
    "--gguf",
    ggufPath,
  ];
  if (opts.launch ?? false) args.push("--launch");
  args.push(...(opts.extra ?? []));
  return args;
}

function dbPath(): string {
  return join(tmpDir, "perf.sqlite");
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "llamactl-eval-perf-launch-ctx-"));
  binPath = join(tmpDir, "llama-server");
  ggufPath = join(tmpDir, "m.gguf");
  storePath = join(tmpDir, "residency", "operations.sqlite");
  writeFileSync(binPath, "fake llama-server");
  writeFileSync(ggufPath, "fake gguf");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["LLAMA_CPP_MODELS"] = join(tmpDir, "models");
  process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
});

afterEach(() => {
  const resetSeams = Reflect.get(evalCmd, "__resetEvalPerfTestSeams") as unknown;
  if (typeof resetSeams === "function") (resetSeams as () => void)();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = "";
});

describe("#521 eval perf --launch ctx", () => {
  test("C1: -c in --flags becomes provenance ctx and the suite ctx", async () => {
    const run = fakeRunPerfSuite();
    installHarness({ runPerfSuite: run.runPerfSuite });

    const { result } = await captureProcessStreams(() =>
      runEval(
        perfArgv({
          dbPath: dbPath(),
          launch: true,
          extra: ["--flags=-ngl 99 -c 8192"],
        }),
      ),
    );

    expect(result).toBe(0);
    expect(run.calls).toHaveLength(1);
    const opts = runOpts(run.calls[0]);
    const provenance = recordField(opts, "provenance");
    const unavailable = recordField(provenance, "unavailable");
    expect(provenance["ctx"]).toBe(8192);
    expect("ctx" in unavailable).toBe(false);
    expect(opts["ctx"]).toBe(8192);
  });

  test("C2a: inline --ctx-size wins over an earlier -c", async () => {
    const run = fakeRunPerfSuite();
    installHarness({ runPerfSuite: run.runPerfSuite });

    const { result } = await captureProcessStreams(() =>
      runEval(
        perfArgv({
          dbPath: dbPath(),
          launch: true,
          extra: ["--flags=-c 4096 --ctx-size=16384"],
        }),
      ),
    );

    expect(result).toBe(0);
    const provenance = recordField(runOpts(run.calls[0]), "provenance");
    expect(provenance["ctx"]).toBe(16384);
    expect(runOpts(run.calls[0])["ctx"]).toBe(16384);
  });

  test("C2b: split --ctx-size form becomes provenance ctx", async () => {
    const run = fakeRunPerfSuite();
    installHarness({ runPerfSuite: run.runPerfSuite });

    const { result } = await captureProcessStreams(() =>
      runEval(
        perfArgv({
          dbPath: dbPath(),
          launch: true,
          extra: ["--flags=--ctx-size 2048"],
        }),
      ),
    );

    expect(result).toBe(0);
    const provenance = recordField(runOpts(run.calls[0]), "provenance");
    expect(provenance["ctx"]).toBe(2048);
    expect(runOpts(run.calls[0])["ctx"]).toBe(2048);
  });

  test("C3: launch without a positive ctx flag names the launched-server reason", async () => {
    const reasons: unknown[] = [];
    const ctxValues: unknown[] = [];

    for (const extra of [["--flags=-ngl 99"], []] as const) {
      const run = fakeRunPerfSuite();
      installHarness({ runPerfSuite: run.runPerfSuite });
      const { result } = await captureProcessStreams(() =>
        runEval(perfArgv({ dbPath: dbPath(), launch: true, extra })),
      );
      expect(result).toBe(0);
      const provenance = recordField(runOpts(run.calls[0]), "provenance");
      ctxValues.push(provenance["ctx"]);
      reasons.push(recordField(provenance, "unavailable")["ctx"]);
    }

    expect(ctxValues).toEqual([null, null]);
    expect(reasons).toEqual([LAUNCH_CTX_UNAVAILABLE, LAUNCH_CTX_UNAVAILABLE]);
  });

  test("C4: --ctx is refused with --launch even when the flags repeat it", async () => {
    const run = fakeRunPerfSuite();
    const harness = installHarness({ runPerfSuite: run.runPerfSuite });

    const { result, stderr } = await captureProcessStreams(() =>
      runEval(
        perfArgv({
          dbPath: dbPath(),
          launch: true,
          extra: ["--ctx", "8192", "--flags=-c 8192"],
        }),
      ),
    );

    expect(result).toBe(1);
    expect(stderr).toBe(`eval perf: ${CTX_REFUSAL}\n`);
    expect(harness.ensureCount()).toBe(0);
    expect(run.calls).toHaveLength(0);
  });

  test("C5: --ctx is refused with --launch when the flags declare no ctx", async () => {
    const run = fakeRunPerfSuite();
    const harness = installHarness({ runPerfSuite: run.runPerfSuite });

    const { result, stderr } = await captureProcessStreams(() =>
      runEval(
        perfArgv({
          dbPath: dbPath(),
          launch: true,
          extra: ["--ctx", "4096", "--flags=-ngl 99"],
        }),
      ),
    );

    expect(result).toBe(1);
    expect(stderr).toBe(`eval perf: ${CTX_REFUSAL}\n`);
    expect(harness.ensureCount()).toBe(0);
    expect(run.calls).toHaveLength(0);
  });

  test("G1 guard: without --launch, --ctx still reaches provenance and the suite", async () => {
    const run = fakeRunPerfSuite();
    installHarness({ initiallyUp: true, runPerfSuite: run.runPerfSuite });

    const { result } = await captureProcessStreams(() =>
      runEval(perfArgv({ dbPath: dbPath(), extra: ["--ctx", "4096"] })),
    );

    expect(result).toBe(0);
    const opts = runOpts(run.calls[0]);
    const provenance = recordField(opts, "provenance");
    expect(provenance["ctx"]).toBe(4096);
    expect(opts["ctx"]).toBe(4096);
  });

  test("G2 guard: without --launch or --ctx, the generic ctx reason is unchanged", async () => {
    const run = fakeRunPerfSuite();
    installHarness({ initiallyUp: true, runPerfSuite: run.runPerfSuite });

    const { result } = await captureProcessStreams(() => runEval(perfArgv({ dbPath: dbPath() })));

    expect(result).toBe(0);
    const provenance = recordField(runOpts(run.calls[0]), "provenance");
    const unavailable = recordField(provenance, "unavailable");
    expect(provenance["ctx"]).toBeNull();
    expect(unavailable["ctx"]).toBe("no positive integer context size supplied");
  });

  test("G3 guard: --launch still records the explicit launch flags", async () => {
    const run = fakeRunPerfSuite();
    installHarness({ runPerfSuite: run.runPerfSuite });

    const { result } = await captureProcessStreams(() =>
      runEval(
        perfArgv({
          dbPath: dbPath(),
          launch: true,
          extra: ["--flags=-ngl 99"],
        }),
      ),
    );

    expect(result).toBe(0);
    const provenance = recordField(runOpts(run.calls[0]), "provenance");
    expect(provenance["flags"]).toEqual(["-ngl", "99"]);
    expect(recordField(provenance, "unavailable")["flags"]).toBeUndefined();
  });
});
