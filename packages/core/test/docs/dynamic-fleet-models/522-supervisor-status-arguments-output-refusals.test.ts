// Part of #522: supervisor status arguments, output and refusals
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const CLI_PATH = "packages/cli/src/commands/supervisor.ts";
const READER_PATH = "packages/fleet-supervisor/src/status-reader.ts";
const DISPATCH_PATH = "packages/cli/src/dispatcher.ts";
const BIN_PATH = "packages/cli/src/bin.ts";
const LOOP_PATH = "packages/fleet-supervisor/src/loop.ts";
const CLI_TEST_PATH = "packages/cli/test/supervisor-status.test.ts";
const READER_TEST_PATH = "packages/fleet-supervisor/test/status-reader.test.ts";
const CITED_PATHS = [
  CLI_PATH,
  READER_PATH,
  DISPATCH_PATH,
  BIN_PATH,
  LOOP_PATH,
  CLI_TEST_PATH,
  READER_TEST_PATH,
];

const HEADING = /^### Arguments, output and refusals of supervisor status/;

const RAW = sectionBody(HEADING);
const S = flat(RAW ?? "");

const cliSrc = readOrEmpty(join(REPO, CLI_PATH));
const readerSrc = readOrEmpty(join(REPO, READER_PATH));
const dispatcherSrc = readOrEmpty(join(REPO, DISPATCH_PATH));
const binSrc = readOrEmpty(join(REPO, BIN_PATH));
const loopSrc = readOrEmpty(join(REPO, LOOP_PATH));

const runSupervisorBody = enclosingBody(cliSrc, "export async function runSupervisor(");

const D1_SENTENCES = [
  "Part of #522.",
  "`llamactl supervisor status [flags]`",
  "`llamactl supervisor` with no subcommand prints the usage on stdout and exits 1",
  "`-h` or `--help` anywhere",
  "exits 0",
  "`Unknown supervisor subcommand: <subcommand>`",
  "on stderr",
  "exits 2",
];

const D2_SENTENCES = [
  "only the `--<flag>=<value>` form",
  "`--limit 5`",
  "silently ignored",
  "`--limit=0`",
  "default of 20",
  "`supervisor: --limit must be finite non-negative (got <value>)`",
  "`supervisor: --interval must be finite non-negative (got <value>)`",
  "`supervisor: clear-ticks must be finite non-negative`",
  "not a finite number",
  "`--journal=<path>`",
];

const D3_SENTENCES = [
  "`local`",
  "`--node <name>`",
  "`extractGlobalFlags`",
  "`--node all`",
  "`No entries found in journal: <path>`",
];

const D4_SENTENCES = [
  "`node <name>: NORMAL (no recent pressure event)`",
  "`node <name>: HIGH for <minutes>m (since <enteredAt>)`",
  "`clear progress: <ticks>/<needed>`",
  "`free_mb=<n> (breach: yes|no) compressor_mb=<n> (breach: yes|no)`",
  "`last <k> pressure-status:`",
  "`hits=<hits>`",
  "`(none)`",
  "indented two spaces",
  "indented four spaces",
  "newest first",
  "sorted by node name",
  "blank line",
];

const D5_SENTENCES = [
  "`--json`",
  "one line",
  '`{"nodes":[]}`',
  "`name`, `state`, `enteredAt`, `durationMs`, `consecutiveClearTicks`, `clearTicksNeeded`, `free_mb`, `compressor_mb`, `headroomBreach`, `compressorBreach`",
  "`recent`",
  "`fleet-transition`",
  "`fleet-pressure-status`",
  "unparseable lines are skipped",
  "`EISDIR`",
  "uncaught error and exit 1",
];

describe("#522 supervisor status arguments, output and refusals", () => {
  test("A0: the arguments/output/refusals section exists", () => {
    expect(RAW, "missing section").toBeDefined();
  });

  test("A1: the section sits between swap observations and the eval matrix", () => {
    const lines = doc.split("\n");
    const headingIndex = lines.findIndex((line) =>
      line.startsWith("### Arguments, output and refusals of supervisor status"),
    );
    const prevIndex = lines.findIndex((line) =>
      line.startsWith("### Supervisor swap observations"),
    );
    const nextIndex = lines.findIndex((line) =>
      line.startsWith("### Running the eval matrix for an arm"),
    );

    expect(headingIndex, "section heading").toBeGreaterThanOrEqual(0);
    expect(prevIndex, "swap observations heading").toBeGreaterThanOrEqual(0);
    expect(nextIndex, "eval matrix heading").toBeGreaterThanOrEqual(0);
    expect(prevIndex, "swap observations heading before section").toBeLessThan(headingIndex);
    expect(headingIndex, "section before eval matrix heading").toBeLessThan(nextIndex);
  });

  test("A2: runSupervisor keeps its argument-handling behavior", () => {
    for (const needle of [
      "return sub ? 0 : 1;",
      "console.error(`Unknown supervisor subcommand: ${sub}`);",
      "return 2;",
      "if (globalNode) flags.node = globalNode;",
      "const journalPath = flags.journal ?? defaultFleetJournalPath();",
    ]) {
      expect(runSupervisorBody, needle).toContain(needle);
    }
    for (const needle of [
      'const limit = num(raw, "--limit=", 0) || undefined;',
      '`supervisor: ${prefix.replace(/=$/, "")} must be finite non-negative (got ${raw.slice(prefix.length)})`',
      "supervisor: clear-ticks must be finite non-negative",
      'node: "local",',
      "No entries found in journal: ${journalPath}",
      "NORMAL (no recent pressure event)",
      "JSON.stringify(report)",
    ]) {
      expect(cliSrc, needle).toContain(needle);
    }
  });

  test("A3: status reader, loop, dispatcher and bin pins", () => {
    for (const needle of [
      "if (opts.node && entry.node !== opts.node) return;",
      "const limit = opts.limit ?? 20;",
      "if (!fs.existsSync(opts.journalPath)) {",
      "return { nodes: [] };",
      "fs.createReadStream(opts.journalPath",
      "recent: [...state.recent].reverse()",
      "report.nodes.sort((a, b) => a.name.localeCompare(b.name));",
      "// Ignore unparseable lines",
    ]) {
      expect(readerSrc, needle).toContain(needle);
    }
    expect(loopSrc, "clearTicks: 5,").toContain("clearTicks: 5,");
    expect(dispatcherSrc, '"--node": "nodeName",').toContain('"--node": "nodeName",');
    expect(binSrc, "process.exit(await runSupervisor(rest));").toContain(
      "process.exit(await runSupervisor(rest));",
    );
  });

  test("P1: every cited path exists and is cited", () => {
    for (const path of CITED_PATHS) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
      expect(S, path).toContain("`" + path + "`");
    }
  });

  test("D1: help and exit codes are documented", () => {
    for (const sentence of D1_SENTENCES) {
      expect(S, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("D2: flag parsing is documented", () => {
    for (const sentence of D2_SENTENCES) {
      expect(S, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("D3: the node filter is documented", () => {
    for (const sentence of D3_SENTENCES) {
      expect(S, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("D4: the text output is documented", () => {
    for (const sentence of D4_SENTENCES) {
      expect(S, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("D5: JSON, journal reading and failure are documented", () => {
    for (const sentence of D5_SENTENCES) {
      expect(S, sentence.slice(0, 100)).toContain(sentence);
    }
    expect(S, "no always-exits-0 claim").not.toContain("always exits 0");
  });
});
