// Part of #522: bench schedule list output, arguments and refusals
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const CLI_SRC = "packages/cli/src/commands/bench-schedule.ts";
const STORE_SRC = "packages/remote/src/bench/schedule.ts";
const ROUTER_SRC = "packages/remote/src/router.ts";
const DISPATCH_SRC = "packages/cli/src/dispatcher.ts";
const CATALOG_SRC = "packages/cli/src/commands/catalog.ts";
const CLI_TEST = "packages/cli/test/bench-schedule.test.ts";

const cli = readOrEmpty(join(REPO, CLI_SRC));
const store = readOrEmpty(join(REPO, STORE_SRC));
const router = readOrEmpty(join(REPO, ROUTER_SRC));
const dispatch = readOrEmpty(join(REPO, DISPATCH_SRC));
const catalog = readOrEmpty(join(REPO, CATALOG_SRC));
const cliTest = readOrEmpty(join(REPO, CLI_TEST));
const S = sectionBody(/^### Reading `bench schedule list` output and arguments/);

const CITED_PATHS = [CLI_SRC, STORE_SRC, ROUTER_SRC, DISPATCH_SRC, CLI_TEST] as const;
const ROW_HEADER_NAMES = [
  "ID",
  "NODE",
  "REL",
  "MODE",
  "KIND",
  "DECLARED",
  "EVERY",
  "STATE",
  "LAST_RUN",
  "LAST_ERROR",
] as const;

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

function sliceBetween(src: string, start: string, end: string): string {
  const startAt = src.indexOf(start);
  expect(startAt, start).toBeGreaterThanOrEqual(0);
  const endAt = src.indexOf(end, startAt);
  expect(endAt, end).toBeGreaterThan(startAt);
  return src.slice(startAt, endAt);
}

function citedPackagePaths(body: string): string[] {
  const matches = body.match(/\bpackages\/[A-Za-z0-9_./-]+\.ts\b/g) ?? [];
  return [...new Set(matches)].sort();
}

describe("#522 bench schedule list output, arguments and refusals", () => {
  test("dispatch order and top-level help", () => {
    const body = enclosingBody(cli, "export async function runBenchSchedule(");
    const helpCheck = 'sub === undefined || sub === "-h" || sub === "--help" || sub === "help"';
    expectNeedles(body, [
      helpCheck,
      "Unknown bench schedule subcommand: ${sub}\\n\\n${USAGE}",
      "refuseUnsupportedGlobals(sub)",
    ]);

    const helpAt = body.indexOf(helpCheck);
    const knownAt = body.indexOf("isKnownSub(sub)");
    const refusalAt = body.indexOf("refuseUnsupportedGlobals(sub)");
    const listAt = body.indexOf('case "list":');
    for (const [label, at] of [
      ["help check", helpAt],
      ["known-subcommand check", knownAt],
      ["global refusal check", refusalAt],
      ["list case", listAt],
    ] as const) {
      expect(at, label).toBeGreaterThanOrEqual(0);
    }
    expect(helpAt).toBeLessThan(knownAt);
    expect(knownAt).toBeLessThan(refusalAt);
    expect(refusalAt).toBeLessThan(listAt);

    expectNeedles(section(), [
      "`Unknown bench schedule subcommand: <subcommand>`",
      "blank line",
      "exits 1",
      "`llamactl bench schedule --help`",
      "exits 0",
    ]);
  });

  test("global refusals name context config and node in order", () => {
    const body = enclosingBody(cli, "function refuseUnsupportedGlobals(");
    expectNeedles(body, [
      "bench schedule: --context is not supported; schedules are stored on ",
      "--cluster-config is not supported; set LLAMACTL_CONFIG instead",
      "--node is only accepted by \\`bench schedule add\\`",
    ]);

    const contextAt = body.indexOf("contextName");
    const configAt = body.indexOf("configPath");
    const nodeAt = body.indexOf("nodeName");
    for (const [label, at] of [
      ["contextName", contextAt],
      ["configPath", configAt],
      ["nodeName", nodeAt],
    ] as const) {
      expect(at, label).toBeGreaterThanOrEqual(0);
    }
    expect(contextAt).toBeLessThan(configAt);
    expect(configAt).toBeLessThan(nodeAt);
    expect(dispatch).toContain('"-n": "nodeName"');

    expectNeedles(section(), [
      "`bench schedule: --context is not supported; schedules are stored on the control plane and resolve their node from the current config when they fire`",
      "`bench schedule: --cluster-config is not supported; set LLAMACTL_CONFIG instead`",
      "``bench schedule list: --node is only accepted by `bench schedule add` ``",
      "`-n`",
    ]);
  });

  test("list arguments accept only json and help", () => {
    expectNeedles(enclosingBody(cli, "function parseJsonArgs("), [
      'if (arg === "--json") json = true;',
      'arg === "-h" || arg === "--help"',
      "Unknown flag: ${arg}",
    ]);

    expectNeedles(section(), [
      "`llamactl bench schedule list [--json]`",
      "`Unknown flag: <arg>`",
      "no `bench schedule list:` prefix",
      "first",
      "left to right",
    ]);
  });

  test("empty store text output and JSON shape", () => {
    const body = enclosingBody(cli, "async function runList(");
    expectNeedles(body, ["No bench schedules", "JSON.stringify(schedules, null, 2)"]);
    expect(body).toMatch(/write\("No bench schedules\\n"\);\s*return 0;/);
    expect(enclosingBody(catalog, "async function runPromotions(")).toMatch(
      /write\("No preset promotions recorded\\n"\);\s*return 1;/,
    );
    const jsonAt = body.indexOf("parsed.json");
    const emptyAt = body.indexOf("schedules.length === 0");
    expect(jsonAt).toBeGreaterThanOrEqual(0);
    expect(emptyAt).toBeGreaterThanOrEqual(0);
    expect(jsonAt).toBeLessThan(emptyAt);
    expect(router).toContain(
      "benchScheduleList: t.procedure.query(() => benchScheduleMod.loadSchedules())",
    );
    expect(enclosingBody(store, "export function loadSchedules(")).toContain(
      "if (!existsSync(path)) return [];",
    );

    expectNeedles(section(), [
      "prints `No bench schedules` and exits 0",
      "Contrast `catalog promotions`, which exits 1 when empty",
      "`[]`",
      "`intervalSeconds`",
      "`lastRunAt`",
      "`lastError`",
      "`null`",
    ]);
  });

  test("table headers cells spacing and fallback values", () => {
    const headersStart = cli.indexOf("const ROW_HEADERS");
    const headersEnd = cli.indexOf("];", headersStart);
    expect(headersStart).toBeGreaterThanOrEqual(0);
    expect(headersEnd).toBeGreaterThan(headersStart);
    const headersLiteral = cli.slice(headersStart, headersEnd);
    let headerAt = -1;
    for (const header of ROW_HEADER_NAMES) {
      const needle = `"${header}",`;
      const at = headersLiteral.indexOf(needle);
      expect(at, needle).toBeGreaterThan(headerAt);
      headerAt = at;
    }

    expectNeedles(enclosingBody(cli, "function rowCells("), [
      "String(row.intervalSeconds)",
      'row.enabled ? "enabled" : "disabled"',
      'row.lastRunAt ?? "-"',
      'row.lastError ?? "-"',
    ]);
    expectNeedles(enclosingBody(cli, "function formatScheduleRows("), [
      '.join("  ")',
      ".trimEnd()",
    ]);

    const sec = section();
    let docHeaderAt = -1;
    for (const header of ROW_HEADER_NAMES) {
      const needle = `\`${header}\``;
      const at = sec.indexOf(needle);
      expect(at, needle).toBeGreaterThan(docHeaderAt);
      docHeaderAt = at;
    }
    expectNeedles(sec, ["two spaces", "`enabled`", "`disabled`", "`-`", "`21600`", "`86400`"]);
  });

  test("every is rendered in seconds and bounded by the router input schema", () => {
    expectNeedles(enclosingBody(cli, "function parseDurationSeconds("), [
      "/^(\\d+)([smhd]?)$/",
      "value <= 0",
    ]);
    expect(cli).toContain(
      "const DURATION_UNITS: Record<string, number> = { d: 86_400, h: 3_600, m: 60, s: 1 };",
    );
    expect(enclosingBody(cli, "function planAddArgs(")).toContain("invalid --every: ${args.every}");
    const bounds =
      /intervalSeconds: z\s*\.number\(\)\s*\.int\(\)\s*\.min\(60\)\s*\.max\(30 \* 24 \* 3600\)/;
    expect(sliceBetween(router, "benchScheduleAdd: t.procedure", ".mutation(")).toMatch(bounds);
    expect(sliceBetween(store, "const benchScheduleBase", "});")).toMatch(bounds);

    expectNeedles(section(), [
      "`bench schedule add: invalid --every: <value>`",
      "The router's `benchScheduleAdd` input schema then bounds the interval to 60 seconds through 30 days",
      "before the store is touched",
      "60 seconds",
      "30 days",
      "`2592000`",
      "`Too small`",
    ]);
  });

  test("placement and cited paths", () => {
    for (const path of CITED_PATHS) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
    expect(cliTest, CLI_TEST).not.toBe("");

    const sec = section();
    for (const path of CITED_PATHS) {
      expect(sec, path).toContain(`\`${path}\``);
    }
    expect(citedPackagePaths(sec)).toEqual([...CITED_PATHS].sort());

    const lines = doc.split("\n");
    const headingAt = lines.findIndex((line) =>
      line.startsWith("### Reading `bench schedule list` output and arguments"),
    );
    const listingAt = lines.findIndex((line) => line.startsWith("### Listing suite schedules"));
    const addRefusalsAt = lines.findIndex((line) =>
      line.startsWith("### Argument refusals for bench schedule add"),
    );
    const comparingAt = lines.findIndex((line) =>
      line.startsWith("### Comparing perf runs for an arm"),
    );
    expect(headingAt).toBeGreaterThanOrEqual(0);
    expect(listingAt).toBeGreaterThanOrEqual(0);
    expect(addRefusalsAt).toBeGreaterThanOrEqual(0);
    expect(comparingAt).toBeGreaterThanOrEqual(0);
    expect(headingAt).toBeGreaterThan(listingAt);
    expect(headingAt).toBeLessThan(addRefusalsAt);
    expect(
      lines.slice(listingAt + 1, comparingAt).filter((line) => line.startsWith("## ")),
    ).toEqual([]);
  });
});
