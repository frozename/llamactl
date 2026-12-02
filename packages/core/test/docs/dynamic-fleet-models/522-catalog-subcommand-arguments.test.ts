// Part of #522: catalog subcommand help and argument handling
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Catalog subcommand help and argument handling$/);

const cliSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/catalog.ts"));
const dispatcherSrc = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));

const CITED_PATHS = [
  "packages/cli/src/commands/catalog.ts",
  "packages/cli/src/dispatcher.ts",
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

function citedPackagePaths(body: string): string[] {
  const matches = body.match(/\bpackages\/[A-Za-z0-9_./-]+\.ts\b/g) ?? [];
  return Array.from(new Set(matches)).sort();
}

describe("#522 catalog subcommand help and argument handling", () => {
  test("T1: section is placed between catalog readout and declared availability", () => {
    section();

    const headingAt = doc.indexOf("### Catalog subcommand help and argument handling");
    expect(headingAt, "after the catalog readout section").toBeGreaterThan(
      doc.indexOf("### Reading candidate rows with"),
    );
    expect(headingAt, "before declared availability at the proxy").toBeLessThan(
      doc.indexOf("### What declared availability does at the proxy"),
    );
  });

  test("T2: cited implementation files exist and carry the documented symbols", () => {
    const s = section();

    for (const path of CITED_PATHS) {
      expect(s, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
    expect(citedPackagePaths(s)).toEqual([...CITED_PATHS].sort());

    expect(cliSrc).toContain("Unknown catalog subcommand: ${sub}\\n\\n${USAGE}");
    expect(cliSrc).toContain("promotions: remote call to '");
    expect(dispatcherSrc).toContain("export function extractGlobalFlags(");
  });

  test("T2b: global flags are removed only before a `--`", () => {
    const s = section();

    const body = flat(enclosingBody(dispatcherSrc, "export function extractGlobalFlags("));
    expect(body, "extractGlobalFlags body").not.toBe("");
    expect(body, "the scan stops at --").toContain(
      'if (arg === "--") { rest.push(...argv.slice(i)); break; }',
    );

    expectNeedles(s, [
      "The global flags are removed wherever they sit before any `--`",
      "the scan stops at `--`, which passes through with everything after it",
    ]);
  });

  test("T3: catalog help and unknown subcommand refusals are documented", () => {
    const s = section();

    const body = enclosingBody(cliSrc, "export async function runCatalog(");
    expect(body, "runCatalog body").not.toBe("");

    const returnZeroAt = body.indexOf("return 0;");
    expect(returnZeroAt, "help return").toBeGreaterThanOrEqual(0);
    const usageWriteAt = body.indexOf("process.stdout.write(USAGE);");
    expect(usageWriteAt, "help writes usage").toBeGreaterThanOrEqual(0);
    expect(usageWriteAt, "usage write precedes the success return").toBeLessThan(returnZeroAt);

    for (const needle of ["case undefined:", 'case "-h":', 'case "--help":', 'case "help":']) {
      const at = body.indexOf(needle);
      expect(at, needle).toBeGreaterThanOrEqual(0);
      expect(at, `${needle} before the success return`).toBeLessThan(returnZeroAt);
    }

    const flatBody = flat(body);
    expect(flatBody, "help writes usage on stdout and exits 0").toContain(
      'case "help": process.stdout.write(USAGE); return 0;',
    );
    expect(flatBody, "unknown subcommand writes on stderr and exits 1").toContain(
      "default: process.stderr.write(`Unknown catalog subcommand: ${sub}\\n\\n${USAGE}`); return 1;",
    );

    expectNeedles(s, [
      "with `help`, `-h` or `--help`, prints the catalog usage on stdout and exits 0",
      "prints `Unknown catalog subcommand: <subcommand>`, a blank line, then the usage, all on stderr, and exits 1",
      "`unpromote`",
      "`remove`",
      "`catalog unpromote`",
      "`catalog remove`",
    ]);
  });

  test("T4: catalog list has no help flag", () => {
    const s = section();

    const body = enclosingBody(cliSrc, "function parseList(");
    expect(body, "parseList body").not.toBe("");
    expect(body).not.toContain('"-h"');
    expect(body).not.toContain('"--help"');

    expectNeedles(s, [
      "`Unknown flag for catalog list: --help`",
      "`Unknown scope: -h (expected all | builtin | custom)`",
    ]);
  });

  test("T5: catalog status has no single-dash help flag", () => {
    const s = section();

    const body = enclosingBody(cliSrc, "async function runStatus(");
    expect(body, "runStatus body").not.toBe("");
    expect(body).toContain('if (arg.startsWith("--")) flags.add(arg);');
    expect(body).toContain('flags.has("--json")');
    expect(body).not.toContain('"-h"');

    const flatBody = flat(body);
    expect(flatBody, "single-dash args are positional").toContain(
      'if (arg.startsWith("--")) flags.add(arg); else if (!rel) rel = arg;',
    );
    expect(flatBody, "extra positional on stderr, exit 1").toContain(
      "process.stderr.write(`Unexpected extra argument: ${arg}\\n`); return 1;",
    );
    expect(flatBody, "missing rel usage on stderr, exit 1").toContain(
      "process.stderr.write(`Usage: llamactl catalog status <rel> [--json]\\n`); return 1;",
    );
    expect(flatBody, "text report path exits 0").toContain("printStatusReport(report); return 0;");
    const printBody = enclosingBody(cliSrc, "function printStatusReport(");
    expect(printBody, "text report writes on stdout").toContain("process.stdout.write(");
    expect(printBody, "text report writes on stdout").not.toContain("process.stderr");

    expectNeedles(s, [
      "`--help`, `--tsv` and any other `--` flag are therefore silently ignored",
      "A single-dash argument is positional, so `catalog status -h` reads `-h` as the rel and prints its report: `catalog=none`",
      "because the rel has no `/`. It then exits 0.",
      "A second positional prints `Unexpected extra argument: <arg>` on stderr with no `catalog status:` prefix and exits 1",
      "it prints `Usage: llamactl catalog status <rel> [--json]` on stderr and exits 1",
    ]);
  });

  test("T6: catalog promotions has help but no JSON form", () => {
    const s = section();

    const body = enclosingBody(cliSrc, "async function runPromotions(");
    expect(body, "runPromotions body").not.toBe("");
    expect(body).toContain('args.includes("-h") || args.includes("--help")');
    expect(body).toContain('getGlobals().nodeName ?? ""');
    expect(body).not.toContain('"--json"');

    const flatBody = flat(body);
    expect(flatBody, "promotions help on stdout, exit 0").toContain(
      'if (args.includes("-h") || args.includes("--help")) { process.stdout.write(USAGE); return 0; }',
    );
    expect(flatBody, "remote failure on stderr, exit 1").toContain(
      "failed: ${(err as Error).message}\\n`, ); return 1;",
    );
    expect(flatBody, "remote failure on stderr").toContain(
      "process.stderr.write( `promotions: remote call to '",
    );

    expectNeedles(s, [
      "`-h` or `--help` anywhere in its arguments prints the full catalog usage on stdout and exits 0",
      "prints `promotions: remote call to '<node>' failed: <message>` on stderr and exits 1",
      "`--json`",
      "no JSON form",
      "default node",
    ]);
  });

  test("T7: global node flags only fan out catalog list", () => {
    const s = section();

    expectNeedles(s, ["`--node`", "`--node all`", "only `catalog list` fans out"]);

    const fanOutCount = cliSrc.split("if (isFanOut()) {").length - 1;
    expect(fanOutCount, "catalog fan-out branch count").toBe(1);
  });
});
