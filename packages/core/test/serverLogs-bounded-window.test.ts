import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveEnv } from "../src/env.js";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { serverLogFile, tailServerLog } from "../src/serverLogs.js";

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
});
