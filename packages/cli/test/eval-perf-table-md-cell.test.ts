import {
  type EngineVersionInfo,
  type EvalProvenance,
  insertPerfRun,
  listPerfRuns,
} from "@llamactl/eval";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as evalCmd from "../src/commands/eval.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

/**
 * RED pins for #521: unavailable perf reasons are arbitrary upstream text,
 * so the markdown table must fold newlines and escape markdown-significant
 * characters for display without mutating the stored row.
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
  clock?: { now(): number };
}

const BODY = "<html>\n  <body>bad | gateway at C:\\models\\m</body>\n</html>";
const RAW = `decode_tps failed: /v1/chat/completions HTTP 502: ${BODY}`;
const EXPECTED = String.raw`| decode_tps | unavailable | unavailable | decode_tps failed: /v1/chat/completions HTTP 502: <html> <body>bad \| gateway at C:\\models\\m</body> </html> |`;

function perfSeams(): (seams: EvalPerfTestSeams) => void {
  const setSeams = Reflect.get(evalCmd, "__setEvalPerfTestSeams") as unknown;
  expect(typeof setSeams).toBe("function");
  return setSeams as (seams: EvalPerfTestSeams) => void;
}

function badGatewayFetch(): typeof fetch {
  const fetchImpl = (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/models")) {
      return Promise.resolve(Response.json({ object: "list", data: [{ id: "m" }] }));
    }
    return Promise.resolve(new Response(BODY, { status: 502 }));
  };
  return fetchImpl as typeof fetch;
}

function provenanceReaders(): EvalPerfProvenanceReaders {
  return {
    hostname: (): string => "h1",
    sha256File: (_path: string): string => {
      throw new Error("sha256File should not be called");
    },
    engineVersion: (_binaryPath: string): EngineVersionInfo => ({
      version: "b9000",
      commit: "abc1234",
    }),
  };
}

function installSeams(extra: Pick<EvalPerfTestSeams, "runPerfSuite"> = {}): void {
  perfSeams()({
    platform: "freebsd",
    clock: { now: (): number => 0 },
    provenanceReaders: provenanceReaders(),
    fetchImpl: badGatewayFetch(),
    ...extra,
  });
}

let tmp = "";
let previousDevStorage: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-eval-perf-md-cell-"));
  previousDevStorage = process.env["DEV_STORAGE"];
  process.env["DEV_STORAGE"] = tmp;
});

afterEach(() => {
  const resetSeams = Reflect.get(evalCmd, "__resetEvalPerfTestSeams") as unknown;
  if (typeof resetSeams === "function") {
    (resetSeams as () => void)();
  }
  if (previousDevStorage === undefined) {
    delete process.env["DEV_STORAGE"];
  } else {
    process.env["DEV_STORAGE"] = previousDevStorage;
  }
  rmSync(tmp, { recursive: true, force: true });
});

interface PerfScenario {
  result: number;
  stdout: string;
  dbPath: string;
}

async function runPerfScenario(
  extra: Pick<EvalPerfTestSeams, "runPerfSuite"> = {},
): Promise<PerfScenario> {
  installSeams(extra);
  const dbPath = join(tmp, "perf.sqlite");
  const { result, stdout } = await captureProcessStreams(() =>
    runEval([
      "perf",
      "--db",
      dbPath,
      "--suite",
      "perf-quick",
      "--run-id",
      "r1",
      "--url",
      "http://127.0.0.1:18080",
      "--engine",
      "gufo",
      "--model",
      "m",
    ]),
  );
  return { result, stdout, dbPath };
}

test("markdown table folds and escapes a multiline unavailable reason (kills: raw printPerfTable interpolation)", async () => {
  const scenario = await runPerfScenario();

  expect(scenario.result).toBe(0);
  expect(scenario.stdout.split("\n")).toContain(EXPECTED);
});

test("markdown table keeps one row per perf metric with exactly five delimiter pipes (kills: raw pipes and newlines splitting rows)", async () => {
  const scenario = await runPerfScenario();

  expect(scenario.result).toBe(0);
  const stdoutLines = scenario.stdout.split("\n");
  const runLineIndex = stdoutLines.indexOf("run_id: r1");
  expect(runLineIndex).toBeGreaterThanOrEqual(0);
  const tableLines = stdoutLines.slice(runLineIndex + 1);
  if (tableLines.at(-1) === "") {
    tableLines.pop();
  }
  expect(tableLines).toHaveLength(17);
  for (const line of tableLines) {
    expect(line.startsWith("| ")).toBe(true);
    expect(line.endsWith(" |")).toBe(true);
    const withoutEscapedBackslashes = line.replaceAll(String.raw`\\`, "");
    const delimiters = withoutEscapedBackslashes.match(/(?<!\\)\|/g);
    expect(delimiters).toHaveLength(5);
  }
});

test("markdown escaping is display-only and the stored unavailable reason stays raw", async () => {
  const scenario = await runPerfScenario();

  expect(scenario.result).toBe(0);
  const db = new Database(scenario.dbPath, { readonly: true });
  try {
    const rows = listPerfRuns(db, { run_id: "r1" });
    const decode = rows.find((row) => row.metric_name === "decode_tps");
    expect(decode?.metric).toEqual({ value: null, status: "unavailable", reason: RAW });
  } finally {
    db.close();
  }
});

const HOSTILE_METRIC_NAME = "decode|tps \n  second line\\x";
const HOSTILE_METRIC_ROW = String.raw`| decode\|tps second line\\x | ok | 1 |  |`;

function provenance(): EvalProvenance {
  return {
    engine: "gufo",
    engine_version: "b9000",
    engine_commit: "abc1234",
    binary_sha256: null,
    gguf_sha256: null,
    hf_revision: null,
    quant: null,
    ctx: null,
    flags: null,
    host: "h1",
  };
}

function hostileMetricNameRunner(db: Database): Promise<unknown> {
  insertPerfRun(db, {
    run_id: "r1",
    model_name: "m",
    suite_name: "perf-quick",
    metric_name: HOSTILE_METRIC_NAME,
    metric: { value: 1, status: "ok" },
    provenance: provenance(),
    started_at: "2026-11-01T00:00:00Z",
    host_machine: "h1",
  });
  return Promise.resolve([]);
}

test("markdown table folds and escapes a metric_name holding a pipe and a newline into one cell (kills: raw metric_name interpolation)", async () => {
  const scenario = await runPerfScenario({ runPerfSuite: hostileMetricNameRunner });

  expect(scenario.result).toBe(0);
  const stdoutLines = scenario.stdout.split("\n");
  const runLineIndex = stdoutLines.indexOf("run_id: r1");
  expect(runLineIndex).toBeGreaterThanOrEqual(0);
  const tableLines = stdoutLines.slice(runLineIndex + 1).filter((line) => line !== "");
  expect(tableLines).toEqual(["| metric | status | value | reason |", HOSTILE_METRIC_ROW]);
});
