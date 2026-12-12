import type { Database } from "bun:sqlite";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as evalCmd from "../src/commands/eval.js";
import { existsSync, mkdtempSync, rmSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

/**
 * RED pins for #521: without --launch, `llamactl eval perf` reads /v1/models
 * before opening perf.sqlite or running a suite step. A failed read is a
 * command failure with the engine URL and the underlying error in the message,
 * not an unhandled rejection. The seams keep every engine answer in-process.
 */

interface RunPerfSuiteCall {
  db: Database;
  opts: unknown;
}

interface RunOutcome {
  result: number;
  stdout: string;
  stderr: string;
  thrown: unknown;
  dbPath: string;
  calls: RunPerfSuiteCall[];
}

const ENGINE_URL = "http://127.0.0.1:18080";
const LIST_FAILURE_PREFIX = `eval perf: could not list the models served at ${ENGINE_URL}: `;

function modelsAnswer(answer: () => Promise<Response>): typeof fetch {
  const fetchImpl = (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/models")) return answer();
    return Promise.reject(new Error(`unexpected engine request: ${url}`));
  };
  return fetchImpl as typeof fetch;
}

function perfArgv(dbPath: string): string[] {
  return [
    "perf",
    "--db",
    dbPath,
    "--suite",
    "perf-quick",
    "--run-id",
    "r1",
    "--url",
    ENGINE_URL,
    "--engine",
    "llamacpp",
    "--model",
    "m",
  ];
}

async function runAgainst(fetchImpl: typeof fetch): Promise<RunOutcome> {
  const dbPath = join(tmp, "perf.sqlite");
  const calls: RunPerfSuiteCall[] = [];
  const runPerfSuite = (db: Database, opts: unknown): Promise<unknown> => {
    calls.push({ db, opts });
    return Promise.resolve([]);
  };
  evalCmd.__setEvalPerfTestSeams({ platform: "linux", fetchImpl, runPerfSuite });

  let thrown: unknown;
  const { result, stdout, stderr } = await captureProcessStreams(async () => {
    try {
      return await evalCmd.runEval(perfArgv(dbPath));
    } catch (error) {
      thrown = error;
      return -1;
    }
  });
  return { result, stdout, stderr, thrown, dbPath, calls };
}

function expectNoSuiteRun(outcome: RunOutcome): void {
  expect(outcome.calls).toHaveLength(0);
  expect(outcome.stdout).not.toContain("run_id:");
  expect(existsSync(outcome.dbPath)).toBe(false);
}

function newlineCount(text: string): number {
  return text.split("\n").length - 1;
}

let tmp = "";
let previousDevStorage: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-eval-perf-models-list-"));
  previousDevStorage = process.env["DEV_STORAGE"];
  process.env["DEV_STORAGE"] = tmp;
});

afterEach(() => {
  evalCmd.__resetEvalPerfTestSeams();
  if (previousDevStorage === undefined) delete process.env["DEV_STORAGE"];
  else process.env["DEV_STORAGE"] = previousDevStorage;
  rmSync(tmp, { recursive: true, force: true });
});

test("unreachable engine reports the /v1/models list failure", async () => {
  const connectError = "Unable to connect. Is the computer able to access the url?";
  const outcome = await runAgainst(modelsAnswer(() => Promise.reject(new TypeError(connectError))));

  expect(outcome.thrown).toBeUndefined();
  expect(outcome.result).toBe(1);
  expect(outcome.stderr).toContain(`${LIST_FAILURE_PREFIX}${connectError}`);
  expectNoSuiteRun(outcome);
});

test("HTTP error from /v1/models reports status and body", async () => {
  const outcome = await runAgainst(
    modelsAnswer(() => Promise.resolve(new Response("engine unavailable", { status: 503 }))),
  );

  expect(outcome.thrown).toBeUndefined();
  expect(outcome.result).toBe(1);
  expect(outcome.stderr).toContain(`${LIST_FAILURE_PREFIX}listModels HTTP 503: engine unavailable`);
  expectNoSuiteRun(outcome);
});

test("non-JSON /v1/models body reports one list failure line", async () => {
  const outcome = await runAgainst(
    modelsAnswer(() => Promise.resolve(new Response("<html>proxy</html>", { status: 200 }))),
  );

  expect(outcome.thrown).toBeUndefined();
  expect(outcome.result).toBe(1);
  expect(outcome.stderr.startsWith(LIST_FAILURE_PREFIX)).toBe(true);
  expect(newlineCount(outcome.stderr)).toBe(1);
  expectNoSuiteRun(outcome);
});

test("non-Error /v1/models rejection is stringified", async () => {
  const outcome = await runAgainst(
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a non-Error rejection is the case under test.
    modelsAnswer(() => Promise.reject("socket hang up")),
  );

  expect(outcome.thrown).toBeUndefined();
  expect(outcome.result).toBe(1);
  expect(outcome.stderr).toContain(`${LIST_FAILURE_PREFIX}socket hang up`);
  expectNoSuiteRun(outcome);
});

test("control: a served-models mismatch keeps the not-serving refusal", async () => {
  const outcome = await runAgainst(
    modelsAnswer(() => Promise.resolve(Response.json({ data: [{ id: "other" }] }))),
  );

  expect(outcome.thrown).toBeUndefined();
  expect(outcome.result).toBe(1);
  expect(outcome.stderr).toContain(
    `eval perf: engine at ${ENGINE_URL} is not serving 'm' (serving: other)`,
  );
  expect(outcome.stderr).not.toContain("could not list");
  expectNoSuiteRun(outcome);
});
