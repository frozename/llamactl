// Part of #522: what llamactl uninstall prints and refuses
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../../src/catalog.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "../../../src/safe-fs.js";
import { uninstall } from "../../../src/uninstall.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### What `llamactl uninstall` prints and refuses$/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

const coreUninstallSrc = readOrEmpty(join(REPO, "packages/core/src/uninstall.ts"));
const cliSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/uninstall.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));

let temp: ReturnType<typeof makeTempRuntime>;
let originalEnv: NodeJS.ProcessEnv;

function writeModelFile(rel: string): void {
  const dir = rel.split("/").slice(0, -1).join("/");
  mkdirSync(join(temp.modelsDir, dir), { recursive: true });
  writeFileSync(join(temp.modelsDir, rel), "");
}

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

describe("#522 what llamactl uninstall prints and refuses", () => {
  beforeEach(() => {
    temp = makeTempRuntime();
    originalEnv = { ...process.env };
    for (const [key, value] of Object.entries(envForTemp(temp))) {
      if (value !== undefined) process.env[key] = value;
    }
    mkdirSync(temp.runtimeDir, { recursive: true });
    mkdirSync(temp.modelsDir, { recursive: true });
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) Reflect.deleteProperty(process.env, key);
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value !== undefined) process.env[key] = value;
    }
    temp.cleanup();
  });

  test("T1: section is placed between rollback and catalog promote qualification", () => {
    section();

    const headingAt = doc.indexOf("### What `llamactl uninstall` prints and refuses");
    expect(headingAt, "after the rollback section").toBeGreaterThan(
      doc.indexOf("### Rolling back a promotion or a pulled candidate"),
    );
    expect(headingAt, "before the catalog promote qualification section").toBeLessThan(
      doc.indexOf("### Qualification flags in catalog promote results"),
    );
  });

  test("T2: cited implementation files exist and carry the documented symbols", () => {
    const s = section();

    for (const path of [
      "packages/core/src/uninstall.ts",
      "packages/cli/src/commands/uninstall.ts",
      "packages/remote/src/router.ts",
    ]) {
      expect(s, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }

    expectNeedles(coreUninstallSrc, [
      "export function uninstall(",
      "function pruneTsv(",
      "function hasRemainingGguf(",
    ]);
    expectNeedles(cliSrc, [
      "Unknown flag: ",
      "Unexpected extra argument: ",
      'case "-f":',
      "uninstall: remote call to '",
    ]);
    expectNeedles(routerSrc, ["uninstall: t.procedure", "rel: z.string().min(1)"]);
  });

  test("T3: CLI argv output, help exits, and refusal exits are documented", () => {
    const s = section();

    expectNeedles(s, [
      "`Unknown flag: <arg>`",
      "`Unexpected extra argument: <arg>`",
      "`-f`",
      "`--force`",
      "`-h`",
      "exits 0",
      "exits 1",
    ]);

    const parser = flat(enclosingBody(cliSrc, "function parseUninstallArgs("));
    expect(parser, "parseUninstallArgs body").not.toBe("");
    const usageAt = parser.indexOf("process.stdout.write(USAGE);");
    const missingRelExitAt = parser.indexOf("return { exit: 1 };", usageAt);
    expect(usageAt, "parser writes usage").toBeGreaterThanOrEqual(0);
    expect(missingRelExitAt, "missing rel exits 1 after usage").toBeGreaterThan(usageAt);
  });

  test("T4: refusal output is exact and non-destructive", () => {
    const s = section();

    for (const rel of ["noslash.gguf", "/x.gguf", "dir/"]) {
      const report = uninstall({ rel });
      expect(report.code, rel).toBe(1);
      expect(report.error, rel).toBe(`Expected rel of form <repo-dir>/<file.gguf>, got: ${rel}`);
      expect(report.actions, rel).toEqual([]);
    }

    const escapePath = join(temp.modelsDir, "..", "escape.gguf");
    writeFileSync(escapePath, "");
    const traversal = uninstall({ rel: "sub/../../escape.gguf" });
    expect(traversal.code).toBe(1);
    expect(traversal.error).toBe("Invalid rel: path traversal not allowed");
    expect(existsSync(escapePath)).toBe(true);

    const missing = uninstall({ rel: "Nope-GGUF/nope.gguf" });
    expect(missing.code).toBe(1);
    expect(missing.error).toBe("No catalog entry and no file on disk for Nope-GGUF/nope.gguf");

    const nonCandidateRows = BUILTIN_CATALOG.filter((row) => row.scope !== "candidate");
    const nonCandidateScopes = [...new Set(nonCandidateRows.map((row) => row.scope))];
    expect(nonCandidateScopes.length, "non-candidate builtin scopes").toBeGreaterThan(0);

    let forceRow: (typeof BUILTIN_CATALOG)[number] | undefined;
    for (const scope of nonCandidateScopes) {
      const row = nonCandidateRows.find((candidate) => candidate.scope === scope);
      expect(row, `builtin row for scope ${scope}`).toBeDefined();
      if (!row) throw new Error(`missing builtin row for scope ${scope}`);
      writeModelFile(row.rel);

      const report = uninstall({ rel: row.rel });
      expect(report.code, row.rel).toBe(1);
      expect(report.error, row.rel).toBe(
        `Refusing to uninstall ${row.rel}: scope=${row.scope} (use --force to override)`,
      );
      expect(existsSync(join(temp.modelsDir, row.rel)), row.rel).toBe(true);
      forceRow ??= row;
    }

    if (!forceRow) throw new Error("missing non-candidate builtin row");
    const forced = uninstall({ rel: forceRow.rel, force: true });
    expect(forced.code).toBe(0);
    expect(forced.actions[0]).toBe(
      `Uninstalling ${forceRow.rel} (scope=${forceRow.scope}, force=1)`,
    );

    expect(s).toContain("any scope other than `candidate`");
    const named = nonCandidateScopes.filter((scope) => s.includes(`\`${scope}\``));
    expect(
      named.length === 0 || named.length === nonCandidateScopes.length,
      `partial non-candidate scope enumeration: ${named.join(", ")}`,
    ).toBe(true);

    expectNeedles(s, [
      "`Expected rel of form <repo-dir>/<file.gguf>, got: <rel>`",
      "`Invalid rel: path traversal not allowed`",
      "`No catalog entry and no file on disk for <rel>`",
      "`Refusing to uninstall <rel>: scope=<scope> (use --force to override)`",
      "`uninstall: remote call to '<node>' failed: <message>`",
      "on stderr",
    ]);
  });

  test("T5: success output names absolute removals and every prune sweep", () => {
    const s = section();

    const rel = "Local-GGUF/local.gguf";
    writeModelFile(rel);
    writeModelFile("Local-GGUF/MMPROJ-F16.gguf");
    const benchFile = join(temp.runtimeDir, "llama-bench-profiles.tsv");
    writeFileSync(benchFile, "other\tOther/o.gguf\tx\n");

    const report = uninstall({ rel });
    expect(report.code).toBe(0);
    expect(report.actions).toEqual([
      "Uninstalling Local-GGUF/local.gguf (scope=unknown, force=0)",
      `  removed ${join(temp.modelsDir, "Local-GGUF/local.gguf")}`,
      `  removed empty dir ${join(temp.modelsDir, "Local-GGUF")} (including mmproj + hf cache)`,
      "  pruned bench profile rows for Local-GGUF/local.gguf",
    ]);
    expect(readFileSync(benchFile, "utf8")).toContain("Other/o.gguf");

    expectNeedles(s, [
      "`Uninstalling <rel> (scope=<scope>, force=<0|1>)`",
      "`scope=unknown`",
      "`removed <models-root>/<rel>`",
      "`removed empty dir <models-root>/<repo-dir> (including mmproj + hf cache)`",
      "absolute path",
      "`LLAMA_CPP_MODELS`",
      "`pruned bench profile rows for <rel>`",
      "`pruned bench history rows for <rel>`",
      "`pruned vision bench rows for <rel>`",
      "`pruned custom catalog entries for <rel>`",
      "even when no row matched",
      "case-insensitive",
    ]);
  });
});
