// Part of #522: arguments, output and refusals of server logs
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(sectionBody(/^### Arguments, output and refusals of server logs$/) ?? "");

const SERVER = readOrEmpty(join(REPO, "packages/cli/src/commands/server.ts"));
const RESOLVE = readOrEmpty(join(REPO, "packages/cli/src/commands/_workload-resolve.ts"));
const DISP = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));
const SERVER_LOGS = readOrEmpty(join(REPO, "packages/core/src/serverLogs.ts"));
const WORKLOAD_RUNTIME = readOrEmpty(join(REPO, "packages/core/src/workloadRuntime.ts"));
const ROUTER = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));

const DOC_NEEDLES = [
  "Part of #522.",
  "`llamactl server logs [--name <workload>] [--follow|-f] [--lines=<N>]`",
  "so `-n` here selects a node and never a line count",
  "The argv is read left to right and the first refusal wins.",
  "`server logs: --name requires a value`",
  "so `--name --follow` names a workload called `--follow`",
  "Only the `=` form of `--lines` is read; `--lines 20` with a space is refused as `Unknown flag: --lines`.",
  "`--lines=12abc` reads as 12",
  "`server logs: invalid --lines: <arg>`",
  "`-h` or `--help` prints the whole `llamactl server` usage on stdout and exits 0, but only when no earlier argument was refused.",
  "`Unknown flag: <flag>` with no `server logs:` prefix",
  "`Unexpected argument '<arg>'; use --name <workload>`",
  "`server logs: <message>`",
  "`no live workloads; pass --name <workload>`",
  "`multiple workloads live (<names>); pass --name <workload>`",
  "`multiple workloads on this node (<names>); pass --name <workload>`",
  "`no workloads assigned to node <node>; pass --name <workload>`",
  "`<LOCAL_AI_RUNTIME_DIR>/workloads/<workload>/llama-server.log`",
  "the usage text calls it the server.log file",
  "the command prints the last N lines (default 50)",
  "A missing log file prints nothing and exits 0, as does `--lines=0`.",
  "the final 1 MiB of the file (`SERVER_LOG_BACKFILL_WINDOW_BYTES`)",
  "polls the file every 200 ms",
  "A file that shrinks (truncated or rotated) is read again from its start",
  "(`SERVER_LOG_MAX_LINE_CHARS`) is dropped and never printed",
  "SIGINT or SIGTERM (Ctrl-C) stops the tail and the command exits 0.",
  "The agent accepts `lines` only as an integer from 0 to 1000, so `--lines=1001` and above fail there.",
  "`server logs: remote call to '<node>' failed: <message>`",
  "it prints as `remote call to ''`",
] as const;

const CITED_PATHS = [
  "packages/cli/src/commands/server.ts",
  "packages/cli/src/commands/_workload-resolve.ts",
  "packages/cli/src/dispatcher.ts",
  "packages/core/src/serverLogs.ts",
  "packages/core/src/workloadRuntime.ts",
  "packages/remote/src/router.ts",
  "packages/cli/test/server.test.ts",
  "packages/core/test/serverLogs.test.ts",
  "packages/core/test/serverLogs-bounded-window.test.ts",
] as const;

const FORBIDDEN = [
  "`--lines <N>`",
  "`server.log`",
  "exits 1 when the log file is missing",
  "`llamactl server status [",
  "`llamactl server stop [",
] as const;

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(section, needle).toContain(needle);
  }
}

describe("#522 server logs arguments, output and refusals", () => {
  test("placement: after the get-workloads refusals section and before downloads", () => {
    const sectionAt = doc.indexOf("\n### Arguments, output and refusals of server logs\n");
    const getDescribeAt = doc.indexOf(
      "\n### Arguments and refusals for get workloads and describe workload\n",
    );
    const downloadAt = doc.indexOf("\n## Download, checksum and rollback\n");

    expect(sectionAt, "server logs section heading is missing").toBeGreaterThanOrEqual(0);
    expect(
      getDescribeAt,
      "get workloads/describe workload section heading is missing",
    ).toBeGreaterThanOrEqual(0);
    expect(downloadAt, "downloads section heading is missing").toBeGreaterThanOrEqual(0);
    expect(sectionAt, "server logs section follows the get workloads section").toBeGreaterThan(
      getDescribeAt,
    );
    expect(sectionAt, "server logs section precedes downloads").toBeLessThan(downloadAt);
  });

  test("section pins the argument scan, refusals and tail behaviour", () => {
    expect(section, "missing section").not.toBe("");
    expectDocNeedles(DOC_NEEDLES);
  });

  test("documented server logs behaviour stays wired in the source", () => {
    const sourceNeedles: readonly (readonly [string, readonly string[]])[] = [
      [
        "packages/cli/src/commands/server.ts",
        [
          "logs [--name <workload>] [--follow|-f] [--lines=<N>]",
          "of the server.log file",
          "= { lines: 50, follow: false };",
          'if (arg === "--follow" || arg === "-f") {',
          'takeNameFlag(args, i, arg, "server logs")',
          "`${label}: --name requires a value`",
          'Number.parseInt(arg.slice("--lines=".length), 10)',
          "if (!Number.isFinite(n) || n < 0) {",
          "`server logs: invalid --lines: ${arg}\\n`",
          "`Unknown flag: ${arg}\\n`",
          "Unexpected argument '${arg}'; use --name <workload>",
          "`server logs: ${(err as Error).message}\\n`",
          "`${e.line}\\n`",
          'process.once("SIGINT", abort);',
          "`server logs: remote call to '${getGlobals().nodeName ?? \"\"}' failed: ${err.message}\\n`",
        ],
      ],
      [
        "packages/cli/src/commands/_workload-resolve.ts",
        [
          "no live workloads; pass --name <workload>",
          "multiple workloads live (",
          "multiple workloads on this node (",
          "no workloads assigned to node ${node}; pass --name <workload>",
        ],
      ],
      ["packages/cli/src/dispatcher.ts", ['"-n": "nodeName",']],
      [
        "packages/core/src/serverLogs.ts",
        [
          'return join(workloadRuntimeDir(resolved, key), "llama-server.log");',
          "export const SERVER_LOG_BACKFILL_WINDOW_BYTES = 1024 * 1024;",
          "export const SERVER_LOG_MAX_LINE_CHARS = 1024 * 1024;",
          "const interval = opts.intervalMs ?? 200;",
          "if (current.size < state.position) {",
        ],
      ],
      [
        "packages/core/src/workloadRuntime.ts",
        ['return join(resolved.LOCAL_AI_RUNTIME_DIR, "workloads");'],
      ],
      ["packages/remote/src/router.ts", ["lines: z.number().int().min(0).max(1000).optional(),"]],
    ];
    const sources: Record<string, string> = {
      "packages/cli/src/commands/server.ts": SERVER,
      "packages/cli/src/commands/_workload-resolve.ts": RESOLVE,
      "packages/cli/src/dispatcher.ts": DISP,
      "packages/core/src/serverLogs.ts": SERVER_LOGS,
      "packages/core/src/workloadRuntime.ts": WORKLOAD_RUNTIME,
      "packages/remote/src/router.ts": ROUTER,
    };

    for (const [path, needles] of sourceNeedles) {
      const source = sources[path] ?? "";
      expect(source, `${path} is missing from the repo`).not.toBe("");
      for (const needle of needles) {
        expect(source, `${path}: ${needle}`).toContain(needle);
      }
    }
  });

  test("cited paths cover the implementation and its tests, and exist", () => {
    expect(section, "missing section").not.toBe("");

    const cited = [...section.matchAll(/`(packages\/[^`]+?\.ts)`/g)].map((match) => match[1] ?? "");
    for (const path of CITED_PATHS) {
      expect(cited, path).toContain(path);
    }
    for (const path of cited) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });

  test("guards: no space-form --lines, no bare server.log token, no foreign sections", () => {
    expect(section, "missing section").not.toBe("");

    for (const needle of FORBIDDEN) {
      expect(section, needle).not.toContain(needle);
    }
  });
});
