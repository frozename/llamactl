// packages/remote/test/ops-chat-audit-tail.test.ts
//
// Pins the read side of the ops-chat JSONL audit sink (#335): tail order,
// the limit window, which lines get skipped, and how dispatch arguments are
// hashed. Append-only behaviour is pinned too because the reader's window is
// defined in terms of appended lines.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  appendOpsChatAudit,
  hashArguments,
  type OpsChatAuditEntry,
  readOpsChatAudit,
} from "../src/ops-chat/audit.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/safe-fs.js";

/** sha256("{}") truncated to the audit's hash width. */
const EMPTY_OBJECT_HASH = "44136fa355b3678a";
/** sha256('{"node":"node-a","command":"restart","tries":2}') truncated to the same width. */
const RESTART_HASH = "c687cacda9ab8c0c";

function entry(tool: string, ts = "2026-04-25T00:00:00.000Z"): OpsChatAuditEntry {
  return {
    ts,
    tool,
    dryRun: false,
    argumentsHash: EMPTY_OBJECT_HASH,
    ok: true,
    durationMs: 1,
  };
}

function tools(entries: OpsChatAuditEntry[]): string[] {
  return entries.map((e) => e.tool);
}

describe("ops-chat audit tail", () => {
  let tmp = "";
  let path = "";
  let prev: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "ops-audit-tail-"));
    path = join(tmp, "audit.jsonl");
    prev = process.env["LLAMACTL_OPS_CHAT_AUDIT"];
    // Scopes every default-path resolution in this file to the tempdir, so a
    // test that forgets an explicit path can never touch the real ~/.llamactl.
    process.env["LLAMACTL_OPS_CHAT_AUDIT"] = path;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env["LLAMACTL_OPS_CHAT_AUDIT"];
    else process.env["LLAMACTL_OPS_CHAT_AUDIT"] = prev;
    rmSync(tmp, { recursive: true, force: true });
  });

  test("case 1: reports the requested path with no entries when the file is absent", () => {
    const missing = join(tmp, "absent.jsonl");
    expect(readOpsChatAudit({ path: missing })).toEqual({ entries: [], path: missing });
    expect(existsSync(missing)).toBe(false);
  });

  test("case 2: returns the tail newest-first", () => {
    for (const tool of ["a", "b", "c"]) {
      appendOpsChatAudit(entry(tool), path);
    }
    expect(tools(readOpsChatAudit({ path }).entries)).toEqual(["c", "b", "a"]);
  });

  test("case 3: limits to the newest lines and keeps them newest-first", () => {
    for (const tool of ["a", "b", "c", "d", "e"]) {
      appendOpsChatAudit(entry(tool), path);
    }
    expect(tools(readOpsChatAudit({ limit: 2, path }).entries)).toEqual(["e", "d"]);
  });

  test("case 4: returns every entry newest-first when the limit exceeds the file", () => {
    for (const tool of ["a", "b", "c", "d"]) {
      appendOpsChatAudit(entry(tool), path);
    }
    const { entries, path: echoed } = readOpsChatAudit({ limit: 10, path });
    expect(tools(entries)).toEqual(["d", "c", "b", "a"]);
    expect(echoed).toBe(path);
  });

  test("case 5: skips blank, whitespace-only and malformed lines", () => {
    const kept: OpsChatAuditEntry = {
      ts: "2026-04-25T00:00:07.000Z",
      tool: "node.restart",
      dryRun: true,
      argumentsHash: RESTART_HASH,
      ok: false,
      durationMs: 12,
      errorCode: "node_unknown",
      errorMessage: "no such node",
      sessionId: "sess-7",
    };
    writeFileSync(path, `\n   \n{not json\n${JSON.stringify(kept)}\n\n`, "utf8");
    expect(readOpsChatAudit({ path }).entries).toEqual([kept]);
  });

  test("case 6: applies the limit to raw lines, before malformed lines are dropped", () => {
    const a = JSON.stringify(entry("a"));
    const b = JSON.stringify(entry("b"));
    // Trailing newline must not count as an extra (empty) line.
    writeFileSync(path, `${a}\n{not json\n${b}\n`, "utf8");
    expect(tools(readOpsChatAudit({ limit: 2, path }).entries)).toEqual(["b"]);
    expect(tools(readOpsChatAudit({ limit: 3, path }).entries).sort()).toEqual(["a", "b"]);
  });

  test("case 6b: whitespace-only lines do not use up a limit slot", () => {
    const a = JSON.stringify(entry("a"));
    const b = JSON.stringify(entry("b"));
    writeFileSync(path, `${a}\n   \t \n${b}\n`, "utf8");
    expect(tools(readOpsChatAudit({ limit: 2, path }).entries)).toEqual(["b", "a"]);
  });

  test("case 7: hashes arguments to the first 16 hex chars of the sha256 digest", () => {
    expect(hashArguments({ node: "node-a", command: "restart", tries: 2 })).toBe(RESTART_HASH);
  });

  test("case 8: hashes undefined and null arguments as the empty object", () => {
    expect(hashArguments({})).toBe(EMPTY_OBJECT_HASH);
    expect(hashArguments(undefined)).toBe(EMPTY_OBJECT_HASH);
    expect(hashArguments(null)).toBe(EMPTY_OBJECT_HASH);
  });

  test("case 9: keeps distinct argument payloads distinct and stays deterministic", () => {
    const restartA = hashArguments({ node: "node-a", command: "restart", tries: 2 });
    expect(hashArguments({ node: "node-a", command: "restart", tries: 2 })).toBe(restartA);
    expect(hashArguments({ node: "node-b", command: "restart", tries: 2 })).not.toBe(restartA);
    expect(hashArguments({ node: "node-a", command: "restart", tries: 3 })).not.toBe(restartA);
    expect(hashArguments([])).not.toBe(hashArguments({}));
    expect(hashArguments("restart")).not.toBe(restartA);
  });

  test("case 10: hashes argument objects by their serialized key order", () => {
    expect(hashArguments({ a: 1, b: 2 })).not.toBe(hashArguments({ b: 2, a: 1 }));
  });

  test("case 11: caps the tail at 100 entries when no limit is given", () => {
    const written: string[] = [];
    for (const index of Array.from({ length: 101 }, (_, i) => i)) {
      const tool = `tool-${String(index).padStart(3, "0")}`;
      appendOpsChatAudit(entry(tool), path);
      written.push(tool);
    }
    const entries = readOpsChatAudit({ path }).entries;
    expect(entries).toHaveLength(100);
    // Set comparison: the default window is the newest 100 dispatches whatever
    // order the reader hands them back in.
    expect(tools(entries).sort()).toEqual(written.slice(1).sort());
  });

  test("case 12: falls back to the LLAMACTL_OPS_CHAT_AUDIT path when none is given", () => {
    appendOpsChatAudit(entry("only"), path);
    const result = readOpsChatAudit();
    expect(result.path).toBe(path);
    expect(tools(result.entries)).toEqual(["only"]);
  });

  test("case 13: appends one JSONL line per dispatch without rewriting history", () => {
    for (const tool of ["first", "second", "third"]) {
      appendOpsChatAudit(entry(tool), path);
    }
    const body = readFileSync(path, "utf8");
    expect(body.endsWith("\n")).toBe(true);
    expect(body.split("\n").filter((line) => line.trim().length > 0)).toHaveLength(3);
    expect(tools(readOpsChatAudit({ path }).entries).sort()).toEqual(["first", "second", "third"]);
  });
});
