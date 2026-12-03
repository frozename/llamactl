import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveEnv } from "../src/env.js";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import {
  SERVER_LOG_MAX_LINE_CHARS,
  serverLogFile,
  ServerLogLineSplitter,
  tailServerLog,
} from "../src/serverLogs.js";

const WINDOW = 1024 * 1024;
const summarize = (line: string): string =>
  line.length > 64 ? `<${String(line.length)} chars>` : line;

let tmp: string;
let resolved: ReturnType<typeof resolveEnv>;
let logPath: string;
const origEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-logs-"));
  process.env["DEV_STORAGE"] = tmp;
  process.env["LOCAL_AI_RUNTIME_DIR"] = tmp;
  resolved = resolveEnv();
  mkdirSync(join(tmp, "workloads", "test-workload"), { recursive: true });
  logPath = serverLogFile(resolved, { name: "test-workload" });
});

afterEach(() => {
  process.env = { ...origEnv };
  rmSync(tmp, { recursive: true, force: true });
});

describe("tailServerLog bounded window", () => {
  test("backfill does not replay a line that starts before the bounded window", async () => {
    writeFileSync(logPath, `before\n${"A".repeat(2 * WINDOW)}\nafter-1\nafter-2\n`, "utf8");
    const seen: string[] = [];
    await tailServerLog({
      key: { name: "test-workload" },
      lines: 5,
      follow: false,
      resolved,
      onLine: (e) => seen.push(e.line),
    });
    expect(seen.map(summarize)).toEqual(["after-1", "after-2"]);
  });

  test("keeps a line that starts exactly at the bounded window boundary", async () => {
    writeFileSync(logPath, `head\n${"L".repeat(WINDOW - 1)}\n`, "utf8");
    const seen: string[] = [];
    await tailServerLog({
      key: { name: "test-workload" },
      lines: 2,
      follow: false,
      resolved,
      onLine: (e) => seen.push(e.line),
    });
    expect(seen.map(summarize)).toEqual([`<${String(WINDOW - 1)} chars>`]);
  });

  test("drops the leading partial line when it crosses into the bounded window", async () => {
    writeFileSync(logPath, `head\n${"L".repeat(WINDOW)}\n`, "utf8");
    const seen: string[] = [];
    await tailServerLog({
      key: { name: "test-workload" },
      lines: 2,
      follow: false,
      resolved,
      onLine: (e) => seen.push(e.line),
    });
    expect(seen.map(summarize)).toEqual([]);
  });

  test("keeps exact tail ordering for short multi-byte lines below the window", async () => {
    const lines = Array.from({ length: 60_000 }, (_, i) =>
      (i + 1) % 7 === 0 ? `é-${String(i)}` : `line-${String(i)}`,
    );
    writeFileSync(logPath, `${lines.join("\n")}\n`, "utf8");
    const seen: string[] = [];
    await tailServerLog({
      key: { name: "test-workload" },
      lines: 1000,
      follow: false,
      resolved,
      onLine: (e) => seen.push(e.line),
    });
    expect(seen.map(summarize)).toEqual(lines.slice(-1000).map(summarize));

    const none: string[] = [];
    await tailServerLog({
      key: { name: "test-workload" },
      lines: 0,
      follow: false,
      resolved,
      onLine: (e) => none.push(e.line),
    });
    expect(none.map(summarize)).toEqual([]);
  });

  test("handles unterminated and empty logs", async () => {
    writeFileSync(logPath, "a\nb\nc", "utf8");
    const unterminated: string[] = [];
    await tailServerLog({
      key: { name: "test-workload" },
      lines: 2,
      follow: false,
      resolved,
      onLine: (e) => unterminated.push(e.line),
    });
    expect(unterminated.map(summarize)).toEqual(["b", "c"]);

    writeFileSync(logPath, "", "utf8");
    const empty: string[] = [];
    await tailServerLog({
      key: { name: "test-workload" },
      lines: 2,
      follow: false,
      resolved,
      onLine: (e) => empty.push(e.line),
    });
    expect(empty.map(summarize)).toEqual([]);
  });

  test("follow mode discards over-window lines without emitting them", async () => {
    writeFileSync(logPath, "", "utf8");
    const seen: string[] = [];
    const ac = new AbortController();
    const task = tailServerLog({
      key: { name: "test-workload" },
      lines: 0,
      follow: true,
      resolved,
      intervalMs: 20,
      signal: ac.signal,
      onLine: (e) => {
        seen.push(e.line);
        if (e.line === "next") ac.abort();
      },
    });
    setTimeout(() => {
      appendFileSync(logPath, "A".repeat(WINDOW + 1));
    }, 30);
    setTimeout(() => {
      appendFileSync(logPath, "B\nnext\n");
    }, 90);
    await task;
    expect(seen.map(summarize)).toEqual(["next"]);
  }, 10_000);

  test("backfill emits nothing when the bounded window holds no newline", async () => {
    writeFileSync(logPath, `head\n${"A".repeat(2 * WINDOW)}`, "utf8");
    const seen: string[] = [];
    await tailServerLog({
      key: { name: "test-workload" },
      lines: 5,
      follow: false,
      resolved,
      onLine: (e) => seen.push(e.line),
    });
    expect(seen.map(summarize)).toEqual([]);
  });

  test("follow mode drops a complete over-cap line appended in one poll", async () => {
    writeFileSync(logPath, "", "utf8");
    const seen: string[] = [];
    const ac = new AbortController();
    const task = tailServerLog({
      key: { name: "test-workload" },
      lines: 0,
      follow: true,
      resolved,
      intervalMs: 20,
      signal: ac.signal,
      onLine: (e) => {
        seen.push(e.line);
        if (e.line === "next") ac.abort();
      },
    });
    setTimeout(() => {
      appendFileSync(logPath, `before\n${"C".repeat(WINDOW + 1)}\nnext\n`);
    }, 30);
    await task;
    expect(seen.map(summarize)).toEqual(["before", "next"]);
  }, 10_000);

  test("follow mode skips a 32 MiB unterminated append and resumes at its newline", async () => {
    writeFileSync(logPath, "", "utf8");
    const seen: string[] = [];
    const ac = new AbortController();
    const task = tailServerLog({
      key: { name: "test-workload" },
      lines: 0,
      follow: true,
      resolved,
      intervalMs: 20,
      signal: ac.signal,
      onLine: (e) => {
        seen.push(e.line);
        if (e.line === "next") ac.abort();
      },
    });
    setTimeout(() => {
      appendFileSync(logPath, "A".repeat(32 * WINDOW));
    }, 30);
    setTimeout(() => {
      appendFileSync(logPath, "\nnext\n");
    }, 150);
    await task;
    expect(seen.map(summarize)).toEqual(["next"]);
  }, 20_000);

  test("follow mode clears the discard state when the log is truncated", async () => {
    writeFileSync(logPath, "", "utf8");
    const seen: string[] = [];
    const ac = new AbortController();
    const task = tailServerLog({
      key: { name: "test-workload" },
      lines: 0,
      follow: true,
      resolved,
      intervalMs: 20,
      signal: ac.signal,
      onLine: (e) => {
        seen.push(e.line);
        if (e.line === "next") ac.abort();
      },
    });
    setTimeout(() => {
      appendFileSync(logPath, "A".repeat(WINDOW + 1));
    }, 30);
    setTimeout(() => {
      writeFileSync(logPath, "fresh\nnext\n", "utf8");
    }, 150);
    await task;
    expect(seen.map(summarize)).toEqual(["fresh", "next"]);
  }, 10_000);
});

describe("ServerLogLineSplitter", () => {
  test("never holds more than the cap while a 32 MiB unterminated line streams in", () => {
    const splitter = new ServerLogLineSplitter();
    const chunk = "A".repeat(64 * 1024);
    let maxHeld = 0;
    for (let i = 0; i < 512; i += 1) {
      expect(splitter.push(chunk)).toEqual([]);
      maxHeld = Math.max(maxHeld, splitter.bufferedChars);
    }
    expect(maxHeld).toBeLessThanOrEqual(SERVER_LOG_MAX_LINE_CHARS);
    expect(splitter.bufferedChars).toBe(0);
    expect(splitter.discarding).toBe(true);
    expect(splitter.push("\nnext\n")).toEqual(["next"]);
    expect(splitter.discarding).toBe(false);
    expect(splitter.bufferedChars).toBe(0);
  });

  test("drops a complete over-cap line within a single chunk", () => {
    const splitter = new ServerLogLineSplitter(8);
    expect(splitter.push("ok\n123456789\n12345678\npart")).toEqual(["ok", "12345678"]);
    expect(splitter.bufferedChars).toBe(4);
    expect(splitter.push("ial\n")).toEqual(["partial"]);
  });

  test("joins a line split across chunks and drops one that outgrows the cap", () => {
    const splitter = new ServerLogLineSplitter(8);
    expect(splitter.push("abcd")).toEqual([]);
    expect(splitter.push("efgh\nxy")).toEqual(["abcdefgh"]);
    expect(splitter.push("1234567")).toEqual([]);
    expect(splitter.discarding).toBe(true);
    expect(splitter.push("89\nz\n")).toEqual(["z"]);
  });

  test("reset clears a pending discard", () => {
    const splitter = new ServerLogLineSplitter(4);
    expect(splitter.push("toolong")).toEqual([]);
    expect(splitter.discarding).toBe(true);
    splitter.reset();
    expect(splitter.discarding).toBe(false);
    expect(splitter.push("ok\n")).toEqual(["ok"]);
  });
});
