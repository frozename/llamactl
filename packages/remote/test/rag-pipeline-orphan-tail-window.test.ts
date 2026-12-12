// Part of #367
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PipelineRecord } from "../src/rag/pipeline/store.js";

import * as orphan from "../src/rag/pipeline/orphan.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const NOW = Date.UTC(2026, 3, 22, 1, 0, 0);
const OLD = new Date(NOW - 20 * 60 * 1000).toISOString();
const WINDOW = 1024 * 1024;

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "rag-orphan-tail-window-"));
  mkdirSync(join(tmp, "p1"), { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function manifest(name: string): PipelineRecord["manifest"] {
  return {
    apiVersion: "llamactl/v1",
    kind: "RagPipeline",
    metadata: { name },
    spec: {
      destination: { ragNode: "kb-pg", collection: "docs" },
      sources: [{ kind: "filesystem", root: "/tmp", glob: "**/*" }],
      transforms: [],
      concurrency: 4,
      on_duplicate: "skip",
    },
  };
}

function record(name: string): PipelineRecord {
  return { name, manifest: manifest(name) };
}

function runStarted(byteLength: number): string {
  const empty = JSON.stringify({ kind: "run-started", ts: OLD, spec_hash: "", sources: ["s"] });
  const padLength = byteLength - Buffer.byteLength(empty);
  expect(padLength).toBeGreaterThanOrEqual(0);
  const line = JSON.stringify({
    kind: "run-started",
    ts: OLD,
    spec_hash: "x".repeat(padLength),
    sources: ["s"],
  });
  expect(Buffer.byteLength(line)).toBe(byteLength);
  return line;
}

function fillerLine(byteLength: number): string {
  const empty = JSON.stringify({
    kind: "doc-ingested",
    source: "s",
    doc_id: "d",
    sha: "h",
    chunk_ids: [],
    pad: "",
  });
  const padLength = byteLength - Buffer.byteLength(empty);
  expect(padLength).toBeGreaterThanOrEqual(0);
  const line = JSON.stringify({
    kind: "doc-ingested",
    source: "s",
    doc_id: "d",
    sha: "h",
    chunk_ids: [],
    pad: "x".repeat(padLength),
  });
  expect(Buffer.byteLength(line)).toBe(byteLength);
  return line;
}

function writeJournal(content: string): void {
  writeFileSync(join(tmp, "p1", "journal.jsonl"), content, "utf8");
}

function detect(): orphan.OrphanedRun[] {
  return orphan.detectOrphanedRuns({
    env: { LLAMACTL_RAG_PIPELINES_DIR: tmp },
    now: () => NOW,
    listPipelines: () => [record("p1")],
  });
}

function expectP1Orphan(): void {
  expect(detect()).toEqual([{ name: "p1", startedAt: OLD, sources: ["s"] }]);
}

describe("rag pipeline orphan journal tail window", () => {
  test("exports a 1 MiB journal tail byte window", () => {
    const orphanWithTailConstant = orphan as typeof orphan & {
      RAG_PIPELINE_JOURNAL_TAIL_MAX_BYTES?: number;
    };
    expect(orphanWithTailConstant.RAG_PIPELINE_JOURNAL_TAIL_MAX_BYTES).toBe(WINDOW);
  });

  test("a run-started line that lies outside the tail byte window is not read", () => {
    writeJournal(`${runStarted(256)}\n${fillerLine(2 * WINDOW)}\n`);
    expect(detect()).toEqual([]);
  });

  test("large old prefix, recent tail is still found", () => {
    writeJournal(`${fillerLine(2 * WINDOW)}\n${runStarted(256)}\n`);
    expectP1Orphan();
  });

  test("window starting exactly on a line boundary keeps the first line", () => {
    writeJournal(`${fillerLine(256)}\n${runStarted(WINDOW - 1)}\n`);
    expectP1Orphan();
  });

  test("window starting mid-line drops the partial fragment", () => {
    // Whitespace padding keeps the torn fragment (and the lookbehind byte) valid JSON once
    // trimmed, so only dropping the partial first line keeps the run-started line unread.
    writeJournal(`${" ".repeat(16)}${runStarted(WINDOW - 1)}\n`);
    expect(detect()).toEqual([]);
  });

  test("a tail window with no newline holds no complete line and reports nothing", () => {
    // The whole window would parse as a run-started line if it were kept.
    writeJournal(`${" ".repeat(16)}${runStarted(WINDOW)}`);
    expect(detect()).toEqual([]);
  });

  test("a missing journal file returns []", () => {
    expect(detect()).toEqual([]);
  });
});
