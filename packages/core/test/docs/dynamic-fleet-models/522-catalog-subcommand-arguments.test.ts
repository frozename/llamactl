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

    expectNeedles(s, [
      "`Unknown catalog subcommand: <subcommand>`",
      "blank line",
      "on stderr",
      "exits 0",
      "exits 1",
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

    expectNeedles(s, [
      "`catalog status -h`",
      "`catalog=none`",
      "silently ignored",
      "`Unexpected extra argument: <arg>`",
      "`Usage: llamactl catalog status <rel> [--json]`",
    ]);
  });

  test("T6: catalog promotions has help but no JSON form", () => {
    const s = section();

    const body = enclosingBody(cliSrc, "async function runPromotions(");
    expect(body, "runPromotions body").not.toBe("");
    expect(body).toContain('args.includes("-h") || args.includes("--help")');
    expect(body).toContain('getGlobals().nodeName ?? ""');
    expect(body).not.toContain('"--json"');

    expectNeedles(s, [
      "`promotions: remote call to '<node>' failed: <message>`",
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
