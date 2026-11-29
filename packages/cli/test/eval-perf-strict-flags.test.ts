import type { EngineVersionInfo } from "@llamactl/eval";
import type { Database } from "bun:sqlite";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as evalCmd from "../src/commands/eval.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { captureProcessStreams, isPlainRecord } from "./helpers.js";

/**
 * RED pins for the next #521 slice: `eval perf` argv parsing is a strict
 * declaration boundary. Repeating a flag, leaving a value blank, or letting
 * the next --flag be consumed as a value is a parse refusal before any engine
 * contact. Inline --flags values remain exempt because their contents are a
 * shell-style launch-flag list and may themselves start with '--'.
 */

const { runEval } = evalCmd;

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
}

const LOOPBACK_URL = "http://127.0.0.1:18080";

function perfSeams(): (seams: EvalPerfTestSeams) => void {
  const setSeams = Reflect.get(evalCmd, "__setEvalPerfTestSeams") as unknown;
  expect(typeof setSeams).toBe("function");
  return setSeams as (seams: EvalPerfTestSeams) => void;
}

interface RunCall {
  db: Database;
  opts: unknown;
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

interface Harness {
  calls: RunCall[];
  fetchCount: () => number;
}

function installSeams(): Harness {
  const run = fakeRunPerfSuite();
  const engine = countingEngineFetch();
  perfSeams()({
    platform: "darwin",
    fetchImpl: engine.fetchImpl,
    provenanceReaders: provenanceFakes(),
    runPerfSuite: run.runPerfSuite,
  });
  return { calls: run.calls, fetchCount: engine.count };
}

function base(tail: readonly string[]): string[] {
  return [
    "perf",
    "--url",
    LOOPBACK_URL,
    "--engine",
    "gufo",
    "--model",
    "m",
    "--suite",
    "perf-quick",
    ...tail,
  ];
}

function baseWithDb(tail: readonly string[] = []): string[] {
  return base(["--db", join(tmp, "perf.sqlite"), "--run-id", "r1", ...tail]);
}

async function expectParseRefusal(
  argv: readonly string[],
  message: string,
  harness: Harness,
): Promise<void> {
  const { result, stderr } = await captureProcessStreams(() => runEval([...argv]));

  expect(result).toBe(1);
  expect(stderr).toBe(`eval perf: ${message}\n`);
  expect(harness.calls).toHaveLength(0);
  expect(harness.fetchCount()).toBe(0);
}

let tmp = "";
let previousDevStorage: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-eval-perf-strict-"));
  previousDevStorage = process.env["DEV_STORAGE"];
  process.env["DEV_STORAGE"] = tmp;
});

afterEach(() => {
  const resetSeams = Reflect.get(evalCmd, "__resetEvalPerfTestSeams") as unknown;
  if (typeof resetSeams === "function") (resetSeams as () => void)();
  if (previousDevStorage === undefined) delete process.env["DEV_STORAGE"];
  else process.env["DEV_STORAGE"] = previousDevStorage;
  rmSync(tmp, { recursive: true, force: true });
});

test("duplicate --model is refused before engine contact (kills: last-wins duplicate flags)", async () => {
  const harness = installSeams();

  await expectParseRefusal(
    baseWithDb(["--model", "other"]),
    "--model given more than once",
    harness,
  );
});

test("duplicate --db is refused before engine contact (kills: last-wins duplicate flags)", async () => {
  const harness = installSeams();

  await expectParseRefusal(
    baseWithDb(["--db", join(tmp, "b.sqlite")]),
    "--db given more than once",
    harness,
  );
});

test("duplicate --launch is refused before engine contact (kills: treating a repeated boolean flag as one declaration)", async () => {
  const harness = installSeams();

  await expectParseRefusal(
    baseWithDb(["--launch", "--launch"]),
    "--launch given more than once",
    harness,
  );
});

test("blank inline --db is refused before opening a store (kills: blank --db opening a temp store)", async () => {
  const harness = installSeams();

  await expectParseRefusal(base(["--run-id", "r1", "--db="]), "missing value for --db", harness);
});

test("blank separate --run-id is refused before engine contact (kills: blank --run-id printing an empty run id)", async () => {
  const harness = installSeams();

  await expectParseRefusal(
    base(["--db", join(tmp, "perf.sqlite"), "--run-id", ""]),
    "missing value for --run-id",
    harness,
  );
});

for (const arg of ["--binary=", "--gguf=", "--quant=", "--quant=   "] as const) {
  const flag = arg.slice(0, arg.indexOf("="));
  test(`blank inline ${flag} is refused before engine contact (kills: accepting a blank inline value)`, async () => {
    const harness = installSeams();

    await expectParseRefusal(baseWithDb([arg]), `missing value for ${flag}`, harness);
  });
}

test("a following --flag is not consumed as the --quant value (kills: consuming a --flag as a value)", async () => {
  const harness = installSeams();

  await expectParseRefusal(
    baseWithDb(["--quant", "--launch"]),
    "missing value for --quant",
    harness,
  );
});

test("inline --flags values may themselves start with -- (guard: launch flags split verbatim)", async () => {
  const harness = installSeams();

  const { result } = await captureProcessStreams(() =>
    runEval(baseWithDb(["--flags=--ctx-size 4096 -ngl 99"])),
  );

  expect(result).toBe(0);
  expect(harness.calls).toHaveLength(1);
  const provenance = recordField(runOpts(harness.calls[0]), "provenance");
  expect(provenance["flags"]).toEqual(["--ctx-size", "4096", "-ngl", "99"]);
});

test("explicit empty --flags stays a declared empty list (guard: empty inline values are meaningful only for --flags)", async () => {
  const harness = installSeams();

  const { result } = await captureProcessStreams(() => runEval(baseWithDb(["--flags="])));

  expect(result).toBe(0);
  expect(harness.calls).toHaveLength(1);
  const provenance = recordField(runOpts(harness.calls[0]), "provenance");
  expect(provenance["flags"]).toEqual([]);
});

test("a separate value starting with a single - is consumed as the --run-id value (kills: refusing any '-' token as the next flag)", async () => {
  const harness = installSeams();

  const { result, stdout } = await captureProcessStreams(() =>
    runEval(base(["--db", join(tmp, "perf.sqlite"), "--run-id", "-r1"])),
  );

  expect(result).toBe(0);
  expect(harness.calls).toHaveLength(1);
  expect(runOpts(harness.calls[0])["run_id"]).toBe("-r1");
  expect(stdout).toContain("run_id: -r1\n");
});

test("a separate --pid -5 reaches positive-integer validation, not missing value (kills: refusing any '-' token as the next flag)", async () => {
  const harness = installSeams();

  await expectParseRefusal(
    baseWithDb(["--pid", "-5"]),
    "--pid must be a positive integer",
    harness,
  );
});
