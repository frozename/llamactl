// Part of #522: fleet journal-tail arguments and output
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const FLEET_CLI_PATH = "packages/cli/src/commands/fleet.ts";
const JOURNAL_PATH = "packages/fleet-supervisor/src/journal.ts";
const BIN_PATH = "packages/cli/src/bin.ts";
const DISPATCH_PATH = "packages/cli/src/dispatcher.ts";
const JOURNAL_TEST_PATH = "packages/fleet-supervisor/test/journalSchema.test.ts";
const CITED_PATHS = [FLEET_CLI_PATH, JOURNAL_PATH, BIN_PATH, DISPATCH_PATH, JOURNAL_TEST_PATH];

const HEADING = /^### Reading `llamactl fleet journal-tail` output and arguments/;
const SECTION_HEADING_TEXT = "### Reading `llamactl fleet journal-tail` output and arguments";
const PREV_HEADING_TEXT = "### Arguments, output and refusals of supervisor status";
const NEXT_HEADING_TEXT = "### Running the eval matrix for an arm";

const RAW = sectionBody(HEADING);
const S = flat(RAW ?? "");

const fleetSrc = readOrEmpty(join(REPO, FLEET_CLI_PATH));
const journalSrc = readOrEmpty(join(REPO, JOURNAL_PATH));
const binSrc = readOrEmpty(join(REPO, BIN_PATH));
const dispatcherSrc = readOrEmpty(join(REPO, DISPATCH_PATH));

const B_SENTENCES = [
  "Part of #522.",
  "`llamactl fleet journal-tail [--journal <path>] [--type <kind>] [--limit <n>]`",
  "`runFleetJournalTail`",
  "`readJournalEntries`",
  "`defaultFleetJournalPath`",
  "`$DEV_STORAGE/fleet-supervisor/journal.jsonl`",
  "`~/.llamactl/fleet-supervisor/journal.jsonl`",
  "the top-level `llamactl --help` text does not list journal-tail",
];

const C_SENTENCES = [
  "`parseFlagValue`",
  "`--journal=<path>`",
  "is silently ignored",
  "The first occurrence of a flag wins",
  "even when it starts with `--`",
  "defaults to 20",
  "`Number.parseInt`",
  "A limit of 0 or a negative limit prints one entry",
  "a non-numeric limit prints the whole journal",
  "`5x` reads 5 and `2.9` reads 2",
  "a flag in last position reads as absent",
  "An empty `--type` means no filter",
];

const D_SENTENCES = [
  "runs before the limit",
  "not even `--type unknown`",
  "`<ts> <kind> <node> <raw>`",
  "`-`",
  "`unknown`",
  "Blank lines are skipped",
  "A missing journal prints nothing and exits 0",
  "are ignored and the tail is printed",
  "`extractGlobalFlags`",
  "never selects a remote journal",
  "`readFileSync`",
  "cannot be read",
  "a stack trace and a non-zero exit",
  "`--node requires a value`",
  "exits 1 before journal-tail runs",
  "or that is JSON `null`, is kept without them",
  "There is no JSON form.",
  "The global `--node`, `-n`, `--context` and `--cluster-config` (the keys of `GLOBAL_FLAG_FIELDS`) are removed by `extractGlobalFlags`",
  "`-n` is the short form of `--node`, not a count: `-n 5` takes 5 as a node name",
  "A trailing global `--node`, `-n`, `--context` or `--cluster-config` with no value is refused",
];

describe("#522 fleet journal-tail arguments and output", () => {
  test("A: the journal-tail section exists between supervisor status and the eval matrix", () => {
    expect(RAW, "missing section").toBeDefined();
    const headingIndex = doc.indexOf(SECTION_HEADING_TEXT);
    const prevIndex = doc.indexOf(PREV_HEADING_TEXT);
    const nextIndex = doc.indexOf(NEXT_HEADING_TEXT);
    expect(prevIndex, "supervisor status heading").toBeGreaterThanOrEqual(0);
    expect(nextIndex, "eval matrix heading").toBeGreaterThanOrEqual(0);
    expect(headingIndex, "section after supervisor status heading").toBeGreaterThan(prevIndex);
    expect(headingIndex, "section before eval matrix heading").toBeLessThan(nextIndex);
  });

  test("B: usage and wiring are documented", () => {
    for (const sentence of B_SENTENCES) {
      expect(S, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("C: flag parsing is documented", () => {
    for (const sentence of C_SENTENCES) {
      expect(S, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("D: filter, output and exit are documented", () => {
    for (const sentence of D_SENTENCES) {
      expect(S, sentence.slice(0, 100)).toContain(sentence);
    }
    expect(S, "no always-exits-0 claim").not.toContain("always exits 0");
  });

  test("P1: every cited path exists and is cited", () => {
    for (const path of CITED_PATHS) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
      expect(S, path).toContain("`" + path + "`");
    }
  });

  test("E1: runFleetJournalTail keeps its argument-handling behavior", () => {
    const body = enclosingBody(fleetSrc, "function runFleetJournalTail(");
    expect(body, "runFleetJournalTail body").not.toBe("");
    for (const needle of [
      "limitRaw ? Number.parseInt(limitRaw, 10) : 20",
      ".slice(-Math.max(1, limit))",
      "entry.kind === typeFilter",
      "return 0;",
    ]) {
      expect(body, needle).toContain(needle);
    }
  });

  test("E2: readJournalEntries guards the read without wrapping it in try", () => {
    const body = enclosingBody(fleetSrc, "function readJournalEntries(");
    expect(body, "readJournalEntries body").not.toBe("");
    for (const needle of [
      "if (!existsSync(path)) return [];",
      'const raw = readFileSync(path, "utf8");',
    ]) {
      expect(body, needle).toContain(needle);
    }
    const beforeRead = body.slice(0, body.indexOf("const raw = readFileSync"));
    expect(beforeRead, "no try around the journal read").not.toContain("try {");
  });

  test("E3: flag lookup and usage string pins", () => {
    for (const needle of [
      "args.findIndex((x) => x === name)",
      "return args[i + 1];",
      "journal-tail [--journal <path>] [--type <kind>] [--limit <n>]",
    ]) {
      expect(fleetSrc, needle).toContain(needle);
    }
  });

  test("E4: bin, dispatcher and journal path pins", () => {
    expect(binSrc, "bin does not special-case journal-tail").not.toContain("fleet journal-tail");
    expect(binSrc, "const code = await main(parsedArgv);").toContain(
      "const code = await main(parsedArgv);",
    );
    expect(binSrc, "process.exit(1);").toContain("process.exit(1);");
    expect(dispatcherSrc, "requires a value").toContain("requires a value`);");
    for (const needle of [
      '"--node": "nodeName",',
      '"-n": "nodeName",',
      '"--context": "contextName",',
      '"--cluster-config": "configPath",',
    ]) {
      expect(enclosingBody(dispatcherSrc, "const GLOBAL_FLAG_FIELDS"), needle).toContain(needle);
    }
    expect(journalSrc, "DEV_STORAGE base").toContain(
      'process.env["DEV_STORAGE"] ?? `${homedir()}/.llamactl`',
    );
  });
});
