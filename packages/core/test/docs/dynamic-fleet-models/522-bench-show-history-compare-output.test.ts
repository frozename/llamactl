// Part of #522: bench show/history/compare output and arguments
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { benchCompare } from "../../../src/bench/compare.js";
import { existsSync } from "../../../src/safe-fs.js";
import { resolveTarget } from "../../../src/target.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(
  sectionBody(/^### Reading bench show, history and compare output and arguments/) ?? "",
);
const BENCH = readOrEmpty(join(REPO, "packages/cli/src/commands/bench.ts"));
const COMPARE = readOrEmpty(join(REPO, "packages/core/src/bench/compare.ts"));
const TARGET = readOrEmpty(join(REPO, "packages/core/src/target.ts"));
const STORE = readOrEmpty(join(REPO, "packages/core/src/bench/store.ts"));
const QUAL_OVERRIDES_ENV = "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE";

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
  }
}

describe("#522 bench show/history/compare output and arguments", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let env: NodeJS.ProcessEnv;
  let savedQualificationOverridesFile: string | undefined;

  beforeEach(() => {
    temp = makeTempRuntime();
    env = envForTemp(temp);
    env["HOME"] = temp.devStorage;
    savedQualificationOverridesFile = process.env[QUAL_OVERRIDES_ENV];
    Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
  });

  afterEach(() => {
    if (savedQualificationOverridesFile === undefined) {
      Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
    } else {
      process.env[QUAL_OVERRIDES_ENV] = savedQualificationOverridesFile;
    }
    temp.cleanup();
  });

  test("(1) section placement", () => {
    const heading = "### Reading bench show, history and compare output and arguments";
    const previous = "### Reading the qualification flag in bench show, history and compare";
    const next = "### Reading the qualification flag in candidate test and workload.list";

    expect(doc.split(heading).length - 1).toBe(1);
    const at = doc.indexOf(heading);
    expect(at).toBeGreaterThan(doc.indexOf(previous));
    expect(at).toBeLessThan(doc.indexOf(next));
  });

  test("(2) help and dispatch", () => {
    const dispatch = enclosingBody(BENCH, "export async function runBench(");
    expect(dispatch).toContain(
      "process.stderr.write(`Unknown bench subcommand: ${sub}\\n\\n${USAGE}`)",
    );
    expect(dispatch).toContain('case "help":');

    for (const signature of [
      "async function runShow(",
      "async function runHistory(",
      "async function runCompare(",
    ]) {
      expect(enclosingBody(BENCH, signature), signature).toContain(
        'args.includes("-h") || args.includes("--help")',
      );
    }

    expectDocNeedles([
      "`-h` or `--help`",
      "`Unknown bench subcommand: <subcommand>`",
      "stderr",
      "exits 0",
    ]);
  });

  test("(3) show output and target arguments", () => {
    const body = enclosingBody(BENCH, "async function runShow(");
    expect(body).toContain('const target = args[0] ?? "current";');
    expect(body).not.toMatch(/args\[[1-9]\]/);
    expect(body).not.toContain("process.stderr.write(`No tuned launch profile recorded");
    expect(body).toContain(
      "process.stdout.write(`No tuned launch profile recorded for ${rel}\\n`);",
    );
    expect(body).toContain("launch_args: bench.serverProfileArgs(row.profile)");
    expect(body).toContain('machine: "legacy"');
    expect(TARGET).toContain('if (raw.endsWith(".gguf") || raw.includes("/")) return raw;');
    expect(TARGET).toContain("return resolved.LOCAL_AI_SOURCE_MODEL;");

    expect(resolveTarget("--json")).toBeNull();
    expect(resolveTarget("Org/x.gguf")).toBe("Org/x.gguf");
    expect(resolveTarget("nope")).toBeNull();

    expectDocNeedles([
      "`llamactl bench show [target]`",
      "`current`",
      "`LOCAL_AI_SOURCE_MODEL`",
      "`resolveTarget`",
      "`packages/core/src/target.ts`",
      "ends in `.gguf` or contains `/`",
      "`Unknown model target: <target>`",
      "`Unknown model target: --json`",
      "`machine=`",
      "`model=`",
      "`mode=`",
      "`ctx=`",
      "`build=`",
      "`profile=`",
      "`gen_tps=`",
      "`prompt_tps=`",
      "`updated_at=`",
      "`launch_args=`",
      "`findLatestProfile`",
      "`findLegacyProfile`",
      "`machine=legacy`",
      "`serverProfileArgs`",
      "`packages/core/src/bench/launchArgs.ts`",
      "`No tuned launch profile recorded for <rel>`",
      "reads only its first argument, and that argument is the target whatever it is: later arguments are ignored",
      "`No tuned launch profile recorded for <rel>` on stdout (not stderr) and exits 1",
    ]);
  });

  test("(4) history output and target arguments", () => {
    const body = enclosingBody(BENCH, "async function runHistory(");
    expect(body).toContain('const targetArg = args[0] ?? "all";');
    expect(body).toContain('targetArg !== "all" && targetArg !== ""');
    expect(body).toContain("lines.sort((a, b) => a.updated_at.localeCompare(b.updated_at));");
    expect(body).toContain("lines.slice(-20)");
    expect(body).not.toContain(".reverse(");
    expect(body).toContain('process.stdout.write("No benchmark history recorded yet\\n");');
    expect(STORE).toContain("export function readBenchHistory(");

    expectDocNeedles([
      "`llamactl bench history [target]`",
      "`all`",
      "`llama-bench-history.tsv`",
      "`readBenchHistory`",
      "`packages/core/src/bench/store.ts`",
      "`<updated_at> | <machine> | model=<rel> | mode=<mode> | ctx=<ctx> | build=<build> | profile=<profile> | gen_tps=<gen_tps> | prompt_tps=<prompt_tps> | launch_args=<launch_args>`",
      "`<updated_at> | legacy | model=<rel> | profile=<profile> | gen_tps=<gen_tps> | prompt_tps=<prompt_tps> | launch_args=<launch_args>`",
      "`updated_at`",
      "last 20",
      "sorted by comparing their `updated_at` strings with `localeCompare`, and the last 20 print oldest first",
      "`No benchmark history recorded yet`",
      "prints nothing and exits 0",
    ]);
  });

  test("(5) compare output and class/scope arguments", () => {
    const body = enclosingBody(BENCH, "async function runCompare(");
    expect(body).toContain('const classFilter = (args[0] ?? "all")');
    expect(body).toContain('const scopeFilter = args[1] ?? "all";');
    expect(body).toContain('process.stdout.write("No tuned launch profiles recorded yet\\n");');
    expect(body).toContain("process.stdout.write(`class=${classFilter} scope=${scopeFilter}\\n`);");

    const tunedRow = enclosingBody(BENCH, "function printTunedCompareRow(");
    expect(tunedRow).toContain("gen=${gen} prompt=${prompt} tuned=${profile}");
    expect(tunedRow).toContain("encode_ms=${encodeMs}");

    const compareRows = enclosingBody(BENCH, "function compareTunedRows(");
    expect(compareRows).toContain("if (gb !== ga) return gb - ga;");
    expect(compareRows).toContain("return pb - pa;");

    const missingBenchmarks = enclosingBody(BENCH, "function printMissingBenchmarks(");
    expect(missingBenchmarks).toContain('"\\nmissing_benchmarks:\\n"');

    expect(COMPARE).toContain('listCatalog("all")');
    expect(COMPARE).toContain("export function hasAnyTunedRecord(");
    expect(COMPARE).toContain("existsSync(join(resolved.LLAMA_CPP_MODELS, rel))");

    expect(benchCompare({ classFilter: "--json" as never, scopeFilter: "all" }, env)).toEqual([]);
    expect(benchCompare({ classFilter: "all", scopeFilter: "no-such-scope" }, env)).toEqual([]);

    expectDocNeedles([
      "`llamactl bench compare [class] [scope]`",
      "`class=<class> scope=<scope>`",
      "`benchCompare`",
      "`packages/core/src/bench/compare.ts`",
      '`listCatalog("all")`',
      "not validated",
      "`class=--json scope=all`",
      "`hasAnyTunedRecord`",
      "`No tuned launch profiles recorded yet`",
      "`gen=`",
      "`prompt=`",
      "`tuned=`",
      "`installed=<yes|no>`",
      "`$LLAMA_CPP_MODELS/<rel>`",
      "`vision=`",
      "`encode_ms=`",
      "`updated=`",
      "`missing_benchmarks:`",
      "sorted by gen tokens per second and then by prompt tokens per second, both descending",
    ]);
  });

  test("(6) cited paths", () => {
    const found = new Set<string>();
    for (const match of S.matchAll(/`(packages\/[^`]+\.ts)`/g)) {
      const path = match[1];
      if (path !== undefined) found.add(path);
    }
    const paths = [...found].sort();

    expect(paths).toEqual([
      "packages/cli/src/commands/bench.ts",
      "packages/core/src/bench/compare.ts",
      "packages/core/src/bench/launchArgs.ts",
      "packages/core/src/bench/store.ts",
      "packages/core/src/target.ts",
    ]);
    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
