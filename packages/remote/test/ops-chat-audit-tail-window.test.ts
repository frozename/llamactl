// Part of #367

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as audit from "../src/ops-chat/audit.js";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "../src/safe-fs.js";

const WINDOW = 4 * 1024 * 1024;
const TS = "2026-04-25T00:00:00.000Z";
const EMPTY_OBJECT_HASH = "44136fa355b3678a";

function line(tool: string, errorMessage?: string): string {
  return JSON.stringify({
    ts: TS,
    tool,
    dryRun: false,
    argumentsHash: EMPTY_OBJECT_HASH,
    ok: true,
    durationMs: 1,
    ...(errorMessage === undefined ? {} : { errorMessage }),
  });
}

function paddedLine(tool: string, targetBytes: number): string {
  const unpadded = line(tool);
  const emptyPadded = line(tool, "");
  const errorMessageOverhead = Buffer.byteLength(emptyPadded) - Buffer.byteLength(unpadded);
  const paddingBytes = targetBytes - Buffer.byteLength(unpadded) - errorMessageOverhead;
  expect(paddingBytes).toBeGreaterThanOrEqual(0);
  const padded = line(tool, "x".repeat(paddingBytes));
  expect(Buffer.byteLength(padded)).toBe(targetBytes);
  return padded;
}

describe("ops-chat audit tail byte window", () => {
  let tmp = "";
  let path = "";
  let prev: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "ops-audit-tail-window-"));
    path = join(tmp, "audit.jsonl");
    prev = process.env["LLAMACTL_OPS_CHAT_AUDIT"];
    process.env["LLAMACTL_OPS_CHAT_AUDIT"] = path;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env["LLAMACTL_OPS_CHAT_AUDIT"];
    else process.env["LLAMACTL_OPS_CHAT_AUDIT"] = prev;
    rmSync(tmp, { recursive: true, force: true });
  });

  test("exports the maximum audit tail window in bytes", () => {
    expect(audit.OPS_CHAT_AUDIT_TAIL_MAX_BYTES).toBe(WINDOW);
  });

  test("drops entries outside the window when a huge line overlaps its start", () => {
    const oldLine = line("old");
    const hugeLine = line("huge", "x".repeat(WINDOW + 1024));
    const aLine = line("a");
    const bLine = line("b");
    writeFileSync(path, `${oldLine}\n${hugeLine}\n${aLine}\n${bLine}\n`, "utf8");

    const tools = audit.readOpsChatAudit({ path, limit: 5 }).entries.map((e) => e.tool);
    expect(tools).toEqual(["b", "a"]);
  });

  test("keeps the first window line when it starts exactly at the boundary", () => {
    const oldLine = line("old");
    const bLine = line("b");
    const aTargetBytes = WINDOW - Buffer.byteLength(`\n${bLine}\n`);
    const aLine = paddedLine("a", aTargetBytes);
    expect(Buffer.byteLength(`${aLine}\n${bLine}\n`)).toBe(WINDOW);
    writeFileSync(path, `${oldLine}\n${aLine}\n${bLine}\n`, "utf8");

    const tools = audit.readOpsChatAudit({ path, limit: 5 }).entries.map((e) => e.tool);
    expect(tools).toEqual(["b", "a"]);
  });

  test("drops a partial first window line when the region is one byte too long", () => {
    const oldLine = line("old");
    const bLine = line("b");
    const aTargetBytes = WINDOW + 1 - Buffer.byteLength(`\n${bLine}\n`);
    const aLine = paddedLine("a", aTargetBytes);
    expect(Buffer.byteLength(`${aLine}\n${bLine}\n`)).toBe(WINDOW + 1);
    writeFileSync(path, `${oldLine}\n${aLine}\n${bLine}\n`, "utf8");

    const tools = audit.readOpsChatAudit({ path, limit: 5 }).entries.map((e) => e.tool);
    expect(tools).toEqual(["b"]);
  });

  test("drops a partial first window line even when its suffix parses as JSON", () => {
    const oldLine = line("old");
    const tornPrefix = '{"ts":"t","to';
    const innerLine = line("partial");
    const bLine = line("b");
    const aTargetBytes = WINDOW - Buffer.byteLength(`${innerLine}\n\n${bLine}\n`);
    const aLine = paddedLine("a", aTargetBytes);
    expect(Buffer.byteLength(`${innerLine}\n${aLine}\n${bLine}\n`)).toBe(WINDOW);
    writeFileSync(path, `${oldLine}\n${tornPrefix}${innerLine}\n${aLine}\n${bLine}\n`, "utf8");

    const tools = audit.readOpsChatAudit({ path, limit: 5 }).entries.map((e) => e.tool);
    expect(tools).toEqual(["b", "a"]);
  });

  test("returns no entries when the window and its lead byte hold no newline", () => {
    writeFileSync(path, `${line("old")}\n${"x".repeat(WINDOW)}123`, "utf8");

    expect(audit.readOpsChatAudit({ path, limit: 5 }).entries).toEqual([]);
  });

  test("drops an unterminated window that is a valid entry suffix of a longer line", () => {
    const oldLine = line("old");
    const aLine = paddedLine("a", WINDOW);
    writeFileSync(path, `${oldLine}\n{"torn${aLine}`, "utf8");

    expect(audit.readOpsChatAudit({ path, limit: 5 }).entries).toEqual([]);
  });

  test("regression: returns the newest 500 small entries from a file larger than the window", () => {
    const lines: string[] = [];
    for (let i = 0; i < 40_000; i += 1) {
      lines.push(`${line(`t${String(i).padStart(5, "0")}`)}\n`);
    }
    writeFileSync(path, lines.join(""), "utf8");
    expect(statSync(path).size).toBeGreaterThan(WINDOW);

    const tools = audit.readOpsChatAudit({ path, limit: 500 }).entries.map((e) => e.tool);
    const expected = Array.from(
      { length: 500 },
      (_, index) => `t${String(39_999 - index).padStart(5, "0")}`,
    );
    expect(tools).toEqual(expected);
  });
});
