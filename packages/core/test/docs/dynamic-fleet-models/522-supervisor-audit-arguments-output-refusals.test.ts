// Part of #522: supervisor audit arguments, output and refusals
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const CLI_PATH = "packages/cli/src/commands/supervisor.ts";
const READER_PATH = "packages/fleet-supervisor/src/audit-reader.ts";
const JOURNAL_PATH = "packages/fleet-supervisor/src/journal.ts";
const MCP_PATH = "packages/mcp/src/tools/fleet.ts";
const BIN_PATH = "packages/cli/src/bin.ts";
const CLI_TEST_PATH = "packages/cli/test/supervisor-audit.test.ts";
const READER_TEST_PATH = "packages/fleet-supervisor/test/audit-reader.test.ts";
const CITED_PATHS = [
  CLI_PATH,
  READER_PATH,
  JOURNAL_PATH,
  MCP_PATH,
  BIN_PATH,
  CLI_TEST_PATH,
  READER_TEST_PATH,
] as const;

const body = sectionBody(/^### Arguments, output and refusals of supervisor audit$/);
const section = flat(body ?? "");

const cliSrc = readOrEmpty(join(REPO, CLI_PATH));
const readerSrc = readOrEmpty(join(REPO, READER_PATH));
const journalSrc = readOrEmpty(join(REPO, JOURNAL_PATH));
const mcpSrc = readOrEmpty(join(REPO, MCP_PATH));
const binSrc = readOrEmpty(join(REPO, BIN_PATH));

describe("#522 supervisor audit arguments, output and refusals", () => {
  test("A0: the Arguments, output and refusals of supervisor audit section exists", () => {
    expect(body).toBeDefined();
  });

  test("A1: the section sits between host reader failures and swap observations", () => {
    expect(body).toBeDefined();
    const headingAt = doc.indexOf("### Arguments, output and refusals of supervisor audit");
    const prevAt = doc.indexOf("### Host reader failures for an arm");
    const nextAt = doc.indexOf("### Reading swap observations in the supervisor journal");

    expect(headingAt, "section heading").toBeGreaterThanOrEqual(0);
    expect(prevAt, "host reader failures heading").toBeGreaterThanOrEqual(0);
    expect(nextAt, "swap observations heading").toBeGreaterThanOrEqual(0);
    expect(headingAt, "section after host reader failures").toBeGreaterThan(prevAt);
    expect(headingAt, "section before swap observations").toBeLessThan(nextAt);
  });

  test("P1: cited repository paths are backticked and exist", () => {
    expect(body).toBeDefined();
    for (const path of CITED_PATHS) {
      expect(section, path).toContain(`\`${path}\``);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });

  test("S1: supervisor audit source pins remain wired", () => {
    for (const needle of [
      "supervisor audit: --audit is deprecated; use --audit-path",
      "limit: flags.limit ?? 50",
      "JSON.stringify(res, null, 2)",
      "malformed lines skipped",
      "e.outcome.padEnd(7)",
      "e.tool.padEnd(30)",
      'obj["error"].slice(0, 40)',
      "str.length > 80",
      'num(raw, "--limit=", 0) || undefined',
      'if (v === "denied" || v === "success" || v === "error") current.outcome = v;',
      'auto:${String(obj["auto"])}',
      'memMb=${String(obj["memMb"])}',
      "must be finite non-negative (got ",
    ]) {
      expect(cliSrc, needle).toContain(needle);
    }

    const auditBody = enclosingBody(cliSrc, "async function runSupervisorAudit(");
    expect(auditBody).not.toBe("");
    expect(auditBody).toContain("readAuditEntries(");
    expect(auditBody).not.toContain("catch");

    const readerBody = enclosingBody(readerSrc, "export async function readAuditEntries(");
    expect(readerBody).not.toBe("");
    expect(readerBody).toContain("fs.existsSync(auditPath)");
    expect(readerBody).toContain("createReadStream");
    expect(readerBody).not.toContain("catch");

    for (const needle of [
      "Math.max(1, Math.min(opts?.limit ?? 50, 500))",
      "b.ts.localeCompare(a.ts)",
      'entry.kind === "mcp-audit"',
      "malformedLines++",
    ]) {
      expect(readerSrc, needle).toContain(needle);
    }
    for (const needle of ["LLAMACTL_FLEET_DIR", "/.llamactl/fleet-supervisor", "audit.jsonl"]) {
      expect(journalSrc, needle).toContain(needle);
    }
    for (const needle of [
      'kind: "mcp-audit"',
      "function appendAudit(",
      'appendAudit("llamactl_admit_measure"',
      'appendAudit("llamactl_supervisor_execute"',
    ]) {
      expect(mcpSrc, needle).toContain(needle);
    }
    expect(binSrc).toContain("process.exit(await runSupervisor(rest))");
  });

  test("D1: help, usage and exit codes are documented", () => {
    expect(body).toBeDefined();
    for (const needle of [
      "exits 2",
      "exits 0",
      "exits 1",
      "Unknown supervisor subcommand: <subcommand>",
      "--help",
      "exits non-zero",
      "a directory",
      "cannot be read",
    ]) {
      expect(section, needle).toContain(needle);
    }
  });

  test("D2: flags, defaults and refusals are documented", () => {
    expect(body).toBeDefined();
    for (const needle of [
      "--audit-path=<path>",
      "--audit=<path>",
      "supervisor audit: --audit is deprecated; use --audit-path",
      "--tool=<name>",
      "exact match",
      "--outcome=",
      "silently ignored",
      "--since=<iso-ts>",
      "--limit=<n>",
      "Default 50",
      "capped at 500",
      "below 1 read as 1",
      "supervisor: --limit must be finite non-negative (got <value>)",
      "--limit 5",
      "LLAMACTL_FLEET_DIR",
    ]) {
      expect(section, needle).toContain(needle);
    }
  });

  test("D3: reader semantics are documented", () => {
    expect(body).toBeDefined();
    for (const needle of [
      "mcp-audit",
      "malformedLines",
      "newest first",
      "localeCompare",
      "unparseable",
      "after filters and before the limit",
    ]) {
      expect(section, needle).toContain(needle);
    }
  });

  test("D4: text output format is documented", () => {
    expect(body).toBeDefined();
    for (const needle of [
      "audit: <n> malformed lines skipped",
      "audit: <path> total=<total> entries=<count>",
      "padded to 7",
      "padded to 30",
      "input=<summary>",
      "detail=<detail>",
      'proposalId:"<v>"',
      'name:"<v>"',
      'error:"<first 40 characters>"',
      "auto:<v>",
      "memMb=<v>",
      'action:"<v>"',
      "cut at 80 characters",
    ]) {
      expect(section, needle).toContain(needle);
    }
  });

  test("D5: JSON output format is documented", () => {
    expect(body).toBeDefined();
    for (const needle of [
      "--json",
      "{entries, total, auditPath, malformedLines}",
      "2-space indent",
    ]) {
      expect(section, needle).toContain(needle);
    }
  });

  test("D6: audit writers are documented", () => {
    expect(body).toBeDefined();
    for (const needle of [
      "llamactl_admit_measure",
      "llamactl_supervisor_execute",
      "@novaproto/mcp-shared",
      "LLAMACTL_MCP_AUDIT_DIR",
      "does not read",
    ]) {
      expect(section, needle).toContain(needle);
    }
  });
});
