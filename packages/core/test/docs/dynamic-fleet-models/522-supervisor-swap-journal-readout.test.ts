// Part of #522: reading swap observations in the supervisor journal
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { SwapRate } from "../../../src/resources/memory.js";

import { existsSync } from "../../../src/safe-fs.js";
import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const LOOP_PATH = "packages/fleet-supervisor/src/loop.ts";
const NODE_PROBE_PATH = "packages/fleet-supervisor/src/node-probe.ts";
const JOURNAL_PATH = "packages/fleet-supervisor/src/journal.ts";
const STATUS_READER_PATH = "packages/fleet-supervisor/src/status-reader.ts";
const TYPES_PATH = "packages/fleet-supervisor/src/types.ts";
const MEMORY_PATH = "packages/core/src/resources/memory.ts";
const CLI_PATH = "packages/cli/src/commands/supervisor.ts";
const SWAP_TEST_PATH = "packages/fleet-supervisor/test/swap-telemetry.test.ts";

const CITED_PATHS = [
  LOOP_PATH,
  NODE_PROBE_PATH,
  JOURNAL_PATH,
  STATUS_READER_PATH,
  TYPES_PATH,
  MEMORY_PATH,
  CLI_PATH,
  SWAP_TEST_PATH,
];

const loopSrc = readOrEmpty(join(REPO, LOOP_PATH));
const nodeProbeSrc = readOrEmpty(join(REPO, NODE_PROBE_PATH));
const journalSrc = readOrEmpty(join(REPO, JOURNAL_PATH));
const statusReaderSrc = readOrEmpty(join(REPO, STATUS_READER_PATH));
const typesSrc = readOrEmpty(join(REPO, TYPES_PATH));
const memorySrc = readOrEmpty(join(REPO, MEMORY_PATH));
const cliSrc = readOrEmpty(join(REPO, CLI_PATH));

const S = flat(sectionBody(/^### Reading swap observations in the supervisor journal/) ?? "");

const SWAP_RATE_REASONS = [
  "unknown-source",
  "stale-source",
  "counter-reset",
  "source-changed",
  "invalid-input",
] as const satisfies readonly Extract<SwapRate, { known: false }>["reason"][];
type MissingSwapReason = Exclude<
  Extract<SwapRate, { known: false }>["reason"],
  (typeof SWAP_RATE_REASONS)[number]
>;
const ALL_SWAP_REASONS_LISTED: [MissingSwapReason] extends [never] ? true : false = true;

describe("#522 supervisor swap journal readout", () => {
  test("S1 loop derives swapRate from two consecutive samples", () => {
    const observe = enclosingBody(loopSrc, "function observeSwapRate(");
    for (const needle of [
      "if (current === undefined) return undefined;",
      'if (previous === undefined) return { known: false, reason: "unknown-source" };',
      "2 * Math.max(opts.intervalMs ?? DEFAULT_INTERVAL_MS, opts.probeTimeoutMs ?? 5000)",
    ]) {
      expect(observe, needle).toContain(needle);
    }
    expect(loopSrc).toContain("const DEFAULT_INTERVAL_MS = 30_000;");
    expect(loopSrc).toContain("...(swapRate ? { swapRate } : {}),");
  });

  test("S2 memory derivation pins rates and refusal reasons", () => {
    const derive = enclosingBody(memorySrc, "export function deriveSwapRate(");
    for (const needle of [
      'reason: "source-changed"',
      'reason: "counter-reset"',
      "(swapInDelta * 1000) / intervalMs",
      "source: current.source",
    ]) {
      expect(derive, needle).toContain(needle);
    }

    const inspect = enclosingBody(memorySrc, "function inspectSwapSample(");
    expect(inspect).toContain('if (sample.status !== "ok") return "unknown-source";');
    expect(inspect).toContain('if (age > maxAgeMs) return "stale-source";');
  });

  test("S3 node probe names both swap counter sources", () => {
    expect(nodeProbeSrc).toContain('const PROC_VMSTAT_PATH = "/proc/vmstat";');
    expect(nodeProbeSrc).toContain('"vm_stat",');
    expect(nodeProbeSrc).toContain('status: "unavailable",');
  });

  test("S4 journal writer and CLI expose the compact journal path", () => {
    expect(journalSrc).toContain("fleet-supervisor/journal.jsonl");
    expect(journalSrc).toContain('process.env["DEV_STORAGE"] ?? `${homedir()}/.llamactl`');
    expect(journalSrc).toContain('appendFileSync(path, JSON.stringify(entry) + "\\n");');

    expect(cliSrc).toContain("--journal=<path>");
    expect(cliSrc).toContain("llamactl supervisor tick  [flags]    (alias for --once)");
  });

  test("S5 status reader stays pressure-only", () => {
    expect(statusReaderSrc).toContain('"fleet-pressure-status"');
    expect(statusReaderSrc).toContain('"fleet-transition"');
    for (const absent of ["swapRate", "swap_io", "fleet-snapshot"]) {
      expect(statusReaderSrc, absent).not.toContain(absent);
    }
  });

  test("S6 fleet snapshot type carries swap sample and rate fields", () => {
    expect(typesSrc).toContain('kind: "fleet-snapshot";');
    expect(typesSrc).toContain("swapRate?: SwapRate;");
    expect(typesSrc).toContain("swap_io?: SwapCounterSample;");
  });

  test("P1 cited paths exist and are linked", () => {
    for (const path of CITED_PATHS) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
      expect(S, path).toContain(`\`${path}\``);
    }
  });

  test("D1 journal location and jq filter", () => {
    for (const needle of [
      "$DEV_STORAGE/fleet-supervisor/journal.jsonl",
      "~/.llamactl/fleet-supervisor/journal.jsonl",
      "--journal=<path>",
      "`defaultFleetJournalPath`",
      "compact JSON, one entry per line",
      '"kind":"fleet-snapshot"',
      "jq -c 'select(.kind==\"fleet-snapshot\") | {at: .ts, swap_io: .node_mem.swap_io, swapRate}'",
    ]) {
      expect(S, needle).toContain(needle);
    }
    expect(S).not.toContain('"kind": "fleet-snapshot"');
  });

  test("D2 swap_io sample shape and unavailable counters", () => {
    for (const needle of [
      "`status`, `source`, `observedAtMs`, `swapInBytes` and `swapOutBytes`",
      "`/proc/vmstat`",
      "`vm_stat`",
      '`"status":"unavailable"` with `observedAtMs`, `swapInBytes` and `swapOutBytes` null',
      "never zero",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("D3 known rate shape and units", () => {
    for (const needle of [
      '"known":true',
      "`swapInBytesPerSec`, `swapOutBytesPerSec`, `intervalMs` and `source`",
      "bytes per second",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("D4 unknown rate reasons are exhaustive", () => {
    expect(ALL_SWAP_REASONS_LISTED).toBe(true);
    expect(S).toContain('"known":false');
    for (const reason of SWAP_RATE_REASONS) {
      expect(S, reason).toContain(`\`${reason}\``);
    }
  });

  test("D5 first tick and staleness window", () => {
    for (const needle of [
      "`llamactl supervisor tick`",
      "--once",
      "always reads",
      "two consecutive ticks",
      "2 × max(--interval, 5 s)",
      "60 s with the default --interval=30",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("D6 absent keys and status output", () => {
    for (const needle of [
      "no `swapRate` key",
      "unsupported-platform",
      "`llamactl supervisor status`",
      "never shows swap",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("D7 legacy page counters are not byte rates", () => {
    for (const needle of ["`node_mem.swap_in`", "`swap_out`", "page counts", "always 0 on Linux"]) {
      expect(S, needle).toContain(needle);
    }
  });
});
