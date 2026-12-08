// Part of #367
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RunSummary } from "../src/rag/pipeline/runtime.js";
import type { RagPipelineManifest } from "../src/rag/pipeline/schema.js";
import type { PipelineRecord } from "../src/rag/pipeline/store.js";

import {
  type PipelineSchedulerOptions,
  startPipelineScheduler,
} from "../src/rag/pipeline/scheduler.js";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

const BASE_NOW = Date.UTC(2026, 3, 21, 10, 30, 0); // 2026-04-21T10:30:00Z
const BASE_TS = new Date(BASE_NOW).toISOString();
const PREEXISTING_ENTRY = {
  kind: "run-started",
  ts: "2026-04-21T00:00:00.000Z",
  spec_hash: "h",
  sources: ["s"],
} as const;

function baseManifest(
  name: string,
  spec: Partial<RagPipelineManifest["spec"]> = {},
): RagPipelineManifest {
  return {
    apiVersion: "llamactl/v1",
    kind: "RagPipeline",
    metadata: { name },
    spec: {
      destination: { ragNode: "kb-pg", collection: "docs" },
      sources: [{ kind: "filesystem", root: "/tmp/x", glob: "**/*" }],
      transforms: [],
      concurrency: 2,
      on_duplicate: "skip",
      ...spec,
    },
  };
}

let tmp = "";
let writeOnlyPaths: string[] = [];
let defaultOptions: PipelineSchedulerOptions;
const FIRE_SUMMARY: RunSummary = {
  total_docs: 1,
  total_chunks: 1,
  skipped_docs: 0,
  errors: 0,
  elapsed_ms: 1,
  per_source: [],
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-pipeline-scheduler-append-only-"));
  writeOnlyPaths = [];
  defaultOptions = {
    once: true,
    now: (): number => BASE_NOW,
    journalPathFor: (name: string): string => join(tmp, `${name}.jsonl`),
    listPipelines: (): never[] => [],
    runPipeline: (): Promise<RunSummary> => Promise.resolve(FIRE_SUMMARY),
    writeLastRun: (): undefined => undefined,
  };
});

afterEach(() => {
  for (const path of writeOnlyPaths) {
    if (existsSync(path)) chmodSync(path, 0o600);
  }
  rmSync(tmp, { recursive: true, force: true });
});

function writeWriteOnlyJournal(name: string): string {
  const path = join(tmp, `${name}.jsonl`);
  writeFileSync(path, `${JSON.stringify(PREEXISTING_ENTRY)}\n`, "utf8");
  chmodSync(path, 0o200);
  writeOnlyPaths.push(path);
  return path;
}

function readLines(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("startPipelineScheduler append-only journaling", () => {
  test.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "an unparseable schedule appends schedule-skipped without reading the journal",
    async () => {
      const path = writeWriteOnlyJournal("bogus");
      const records: PipelineRecord[] = [
        { name: "bogus", manifest: baseManifest("bogus", { schedule: "@monthly" }) },
      ];
      let report: unknown;
      const h = startPipelineScheduler({
        ...defaultOptions,
        listPipelines: () => records,
        onTick: (r) => {
          report = r;
        },
      });
      await h.done;

      chmodSync(path, 0o600);
      const lines = readLines(path);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toEqual(PREEXISTING_ENTRY);
      const expected = {
        kind: "schedule-skipped",
        ts: BASE_TS,
        reason: "schedule-unparseable",
        schedule: "@monthly",
      };
      expect(lines[1]).toEqual(expected);
      expect(readFileSync(path, "utf8")).toBe(
        `${JSON.stringify(PREEXISTING_ENTRY)}\n${JSON.stringify(expected)}\n`,
      );
      expect((report as { unparseable: string[] }).unparseable).toEqual(["bogus"]);
    },
  );

  test.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "a due schedule appends schedule-fired without reading the journal",
    async () => {
      const path = writeWriteOnlyJournal("p1");
      const records: PipelineRecord[] = [
        { name: "p1", manifest: baseManifest("p1", { schedule: "@every 15m" }) },
      ];
      let runCalls = 0;
      let report: unknown;
      const h = startPipelineScheduler({
        ...defaultOptions,
        listPipelines: () => records,
        runPipeline: async () => {
          await Promise.resolve();
          runCalls += 1;
          return FIRE_SUMMARY;
        },
        onTick: (r) => {
          report = r;
        },
      });
      await h.done;

      chmodSync(path, 0o600);
      const lines = readLines(path);
      expect((report as { fired: string[] }).fired).toEqual(["p1"]);
      expect(runCalls).toBe(1);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toEqual(PREEXISTING_ENTRY);
      const expected = {
        kind: "schedule-fired",
        ts: BASE_TS,
        schedule: "@every 15m",
        next_at: new Date(BASE_NOW + 15 * 60_000).toISOString(),
      };
      expect(lines[1]).toEqual(expected);
      expect(readFileSync(path, "utf8")).toBe(
        `${JSON.stringify(PREEXISTING_ENTRY)}\n${JSON.stringify(expected)}\n`,
      );
    },
  );

  test("a missing journal directory is created on append", async () => {
    const records: PipelineRecord[] = [
      { name: "bogus", manifest: baseManifest("bogus", { schedule: "@monthly" }) },
    ];
    const h = startPipelineScheduler({
      ...defaultOptions,
      journalPathFor: (name: string): string => join(tmp, "nested", "deeper", `${name}.jsonl`),
      listPipelines: () => records,
    });
    await h.done;

    const path = join(tmp, "nested", "deeper", "bogus.jsonl");
    expect(existsSync(path)).toBe(true);
    const lines = readLines(path);
    expect(lines).toHaveLength(1);
    const expected = {
      kind: "schedule-skipped",
      ts: BASE_TS,
      reason: "schedule-unparseable",
      schedule: "@monthly",
    };
    expect(lines[0]).toEqual(expected);
    expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(expected)}\n`);
  });
});
