import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const DOC_INVOCATION = "`bun packages/eval/src/matrix/cli.ts --models <json> --workloads <names>`";
const DOC_OUT_DB_DEFAULT = "`--out-db` defaults to `packages/eval/results/matrix.db`";
const DOC_CONCURRENCY_DEFAULT = "`--concurrency` defaults to 1";
const DOC_CONCURRENCY_RANGE = "an integer from 1 to 8";

const BASE_WORKLOAD_NAME_NEEDLES = [
  "`code-humaneval`",
  "`code-mbpp`",
  "`kv-warm-bench`",
  "`memory-efficacy-binary`",
  "`memory-efficacy-4way`",
  "`memory-efficacy-4way-balanced`",
  "`memory-recall`",
  "`project-brief-gen`",
  "`reasoning-arc`",
  "`reasoning-gsm8k`",
  "`reasoning-mmlu-pro`",
  "`task-refiner-rubric`",
  "`tool-call-grammar`",
] as const;

const DOC_REFUSALS_BEFORE_DB = "before the matrix db is opened";
const DOC_REFUSALS_DO_NOT_WRITE_DB = "none of the refusals above opens or writes the db";

const DOC_EXTERNAL_ENGINE_MANAGED = "`gufo` and `kapitsa` specs cannot set `managed: true`";
const DOC_QUARANTINED_INVALID_FIELD =
  "a quarantined entry with an invalid field refuses as `invalid ModelSpec`, not as quarantined";

const ORDER = [
  "`unknown report format: <value>`",
  "`--concurrency must be an integer between 1 and 8`",
  "`--run-id and --report-all-runs are mutually exclusive`",
  "`--corpus-override entry must be workload=path, got: <entry>`",
  "`--corpus-override has duplicate entry for workload: <workload>`",
  "`invalid ModelSpec: unknown engine <engine>`",
  "`invalid ModelSpec: engine <engine> is not managed by eval; set managed=false and run the server externally`",
  "`--models points to an empty list (<path>); nothing to bench`",
  "`refusing to run quarantined models spec <path>`",
  "`unknown workload: <name>`",
  "`--corpus-override references workload <name> which is not in --workloads`",
] as const;

const DOC_RUN_ID_LINE = "`runId=<id> cellsWritten=<n>`";
const DOC_ALL_RUNS_LINE = "`report-mode=all-runs`";
const DOC_REPORT_OUTPUTS = "`<path>.md` and `<path>.csv`";
const DOC_REPORT_OUT_REQUIRED = "`--report-out is required when --report is set`";
const DOC_REPORT_AFTER_CELLS = "after the run's cells are already in the db";
const DOC_NO_RUN_ID_LINE = "prints no `runId=` line";
const DOC_RUN_ID_DEFAULT =
  "`--run-id <id>` names the run; without it the id is the start time in ISO form plus 8 hex characters";

const DOC_ERROR_EXIT = "prints the error message on stderr and exits 1";
const DOC_HELP_EXIT = "`-h` or `--help` prints the usage on stdout and exits 0";

const PINNED = [
  "packages/eval/src/matrix/cli.ts",
  "packages/eval/src/matrix/runner.ts",
  "packages/eval/src/matrix/types.ts",
] as const;

// Part of #522: eval matrix run arguments and output slice.
describe("#522 running the eval matrix for an arm", () => {
  const cli = readOrEmpty(join(REPO, "packages/eval/src/matrix/cli.ts"));
  const runner = readOrEmpty(join(REPO, "packages/eval/src/matrix/runner.ts"));
  const types = readOrEmpty(join(REPO, "packages/eval/src/matrix/types.ts"));

  const S = flat(sectionBody(/^### Running the eval matrix for an arm/) ?? "");

  const parse = enclosingBody(cli, "export function parseArgs(");
  const load = enclosingBody(cli, "export async function loadModels(");
  const resolve = enclosingBody(cli, "function resolveWorkloads(");
  const report = enclosingBody(cli, "export async function writeReport(");
  const main = enclosingBody(cli, "async function main(");
  const known = enclosingBody(cli, "function getKnownWorkloads(");

  // Kills: changing the invocation shape, the db default, the concurrency
  // default, or the accepted concurrency range.
  test("invocation and defaults", () => {
    for (const needle of [
      DOC_INVOCATION,
      DOC_OUT_DB_DEFAULT,
      DOC_CONCURRENCY_DEFAULT,
      DOC_CONCURRENCY_RANGE,
    ]) {
      expect(S, needle).toContain(needle);
    }

    for (const [name, body] of [
      ["parse", parse],
      ["load", load],
      ["resolve", resolve],
      ["report", report],
      ["main", main],
      ["known", known],
    ] as const) {
      expect(body.length, name).toBeGreaterThan(0);
    }
    expect(parse).toContain('readArg("--out-db") ?? "packages/eval/results/matrix.db"');
    expect(parse).toContain("concurrencyRaw ? Number.parseInt(concurrencyRaw, 10) : 1");
    expect(parse).toContain("concurrency < 1 || concurrency > 8");
  });

  // Kills: dropping or renaming a workload key without documenting it, or
  // changing the unknown-workload refusal text.
  test("known workload names", () => {
    for (const needle of BASE_WORKLOAD_NAME_NEEDLES) {
      expect(S, needle).toContain(needle);
    }

    const names = Array.from(known.matchAll(/"([a-z0-9-]+)":/g))
      .map((match) => match[1])
      .filter((name): name is string => name !== undefined);
    expect(names.length).toBeGreaterThanOrEqual(13);
    for (const name of names) {
      const needle = "`" + name + "`";
      expect(S, needle).toContain(needle);
    }
    expect(resolve).toContain("throw new Error(`unknown workload: ${name}`);");
  });

  // Kills: changing a parse refusal, reordering validation so a later refusal
  // wins, or opening the db before argument and workload resolution finishes.
  test("parse refusals and their order in the source", () => {
    for (const needle of [DOC_REFUSALS_BEFORE_DB, DOC_REFUSALS_DO_NOT_WRITE_DB]) {
      expect(S, needle).toContain(needle);
    }

    expect(cli).toContain("unknown report format: ${raw}");
    expect(cli).toContain("--corpus-override entry must be workload=path, got: ${trimmed}");
    expect(cli).toContain("--corpus-override has duplicate entry for workload: ${workload}");
    expect(parse).toContain("--concurrency must be an integer between 1 and 8");
    expect(parse).toContain("--run-id and --report-all-runs are mutually exclusive");

    const reportFormatAt = parse.indexOf("parseReportFormat(");
    const concurrencyAt = parse.indexOf("--concurrency must be");
    const mutuallyExclusiveAt = parse.indexOf("mutually exclusive");
    const usageAt = parse.indexOf("usage:");
    const corpusOverridesAt = parse.indexOf("parseCorpusOverrides(corpusOverrideRaw)");
    for (const index of [
      reportFormatAt,
      concurrencyAt,
      mutuallyExclusiveAt,
      usageAt,
      corpusOverridesAt,
    ]) {
      expect(index).toBeGreaterThanOrEqual(0);
    }
    expect(reportFormatAt).toBeLessThan(concurrencyAt);
    expect(concurrencyAt).toBeLessThan(mutuallyExclusiveAt);
    expect(mutuallyExclusiveAt).toBeLessThan(usageAt);
    expect(usageAt).toBeLessThan(corpusOverridesAt);

    const parseArgsAt = main.indexOf("parseArgs(process.argv.slice(2))");
    const loadModelsAt = main.indexOf("await loadModels(modelsPath)");
    const resolveWorkloadsAt = main.indexOf("resolveWorkloads(workloadsArg, corpusOverrides)");
    const databaseAt = main.indexOf("new Database(outDb)");
    const runMatrixAt = main.indexOf("await runMatrix(");
    for (const index of [parseArgsAt, loadModelsAt, resolveWorkloadsAt, databaseAt, runMatrixAt]) {
      expect(index).toBeGreaterThanOrEqual(0);
    }
    expect(parseArgsAt).toBeLessThan(loadModelsAt);
    expect(loadModelsAt).toBeLessThan(resolveWorkloadsAt);
    expect(resolveWorkloadsAt).toBeLessThan(databaseAt);
    expect(databaseAt).toBeLessThan(runMatrixAt);
  });

  // Kills: moving quarantine ahead of schema validation, dropping the empty
  // list refusal, permitting managed external engines, or reversing the
  // workload and corpus-override refusals.
  test("models-file and workload refusals and their order in the source", () => {
    for (const needle of [DOC_EXTERNAL_ENGINE_MANAGED, DOC_QUARANTINED_INVALID_FIELD]) {
      expect(S, needle).toContain(needle);
    }

    expect(load).toContain("--models points to an empty list (${modelsPath}); nothing to bench");
    expect(cli).toContain("refusing to run quarantined models spec ${sourcePath}: ");
    expect(cli).toContain(
      "is not managed by eval; set managed=false and run the server externally",
    );
    expect(resolve).toContain("which is not in --workloads");
    expect(types).toContain('return engine === "gufo" || engine === "kapitsa";');

    const validateAt = load.indexOf(".map(validateModelSpec)");
    const emptyListAt = load.indexOf("empty list");
    const quarantinedAt = load.indexOf("assertNoQuarantinedModels(models, modelsPath)");
    for (const index of [validateAt, emptyListAt, quarantinedAt]) {
      expect(index).toBeGreaterThanOrEqual(0);
    }
    expect(validateAt).toBeLessThan(emptyListAt);
    expect(emptyListAt).toBeLessThan(quarantinedAt);

    const unknownWorkloadAt = resolve.indexOf("unknown workload");
    const overrideNotRequestedAt = resolve.indexOf("which is not in --workloads");
    expect(unknownWorkloadAt).toBeGreaterThanOrEqual(0);
    expect(overrideNotRequestedAt).toBeGreaterThanOrEqual(0);
    expect(unknownWorkloadAt).toBeLessThan(overrideNotRequestedAt);
  });

  // Kills: omitting a documented refusal, duplicating one, or changing the
  // documented precedence order.
  test("documented refusal order", () => {
    for (const needle of ORDER) {
      expect(S.split(needle).length).toBe(2);
    }

    let previous = -1;
    for (const needle of ORDER) {
      const index = S.indexOf(needle);
      expect(index).toBeGreaterThan(previous);
      previous = index;
    }
  });

  // Kills: changing the stdout contract, writing reports before cells land,
  // changing report output names, or changing generated run-id composition.
  test("stdout and the report step", () => {
    for (const needle of [
      DOC_RUN_ID_LINE,
      DOC_ALL_RUNS_LINE,
      DOC_REPORT_OUTPUTS,
      DOC_REPORT_OUT_REQUIRED,
      DOC_REPORT_AFTER_CELLS,
      DOC_NO_RUN_ID_LINE,
      DOC_RUN_ID_DEFAULT,
    ]) {
      expect(S, needle).toContain(needle);
    }

    expect(main).toContain("runId=${result.runId} cellsWritten=${String(result.cellsWritten)}");
    expect(main).toContain('process.stdout.write("report-mode=all-runs');
    const writeReportAt = main.indexOf("await writeReport(");
    const runIdLineAt = main.indexOf("runId=${result.runId}");
    expect(writeReportAt).toBeGreaterThanOrEqual(0);
    expect(runIdLineAt).toBeGreaterThanOrEqual(0);
    expect(writeReportAt).toBeLessThan(runIdLineAt);

    expect(report).toContain('"--report-out is required when --report is set"');
    expect(report).toContain("`${opts.reportOut}.md`");
    expect(report).toContain("`${opts.reportOut}.csv`");
    expect(runner).toContain(
      "opts.runId ?? `${new Date().toISOString()}-${randomUUID().slice(0, 8)}`",
    );
  });

  // Kills: swallowing the error message, exiting zero on failure, or changing
  // the help flags and their zero-exit contract.
  test("exit and help", () => {
    for (const needle of [DOC_ERROR_EXIT, DOC_HELP_EXIT]) {
      expect(S, needle).toContain(needle);
    }

    expect(cli).toContain("console.error(error instanceof Error ? error.message : String(error));");
    expect(cli).toContain("process.exit(1);");
    expect(main).toContain('process.argv.includes("--help") || process.argv.includes("-h")');
  });

  // Kills: dropping a source citation, citing a non-matrix file, or renaming
  // one of the three pinned implementation files.
  test("cited paths", () => {
    for (const pinned of PINNED) {
      expect(S, pinned).toContain(pinned);
      expect(existsSync(join(REPO, pinned))).toBe(true);
    }

    const cited = Array.from(S.matchAll(/`(packages\/[^`]+\.ts)`/g))
      .map((match) => match[1])
      .filter((path): path is string => path !== undefined);
    expect(cited.length).toBeGreaterThan(0);
    for (const path of cited) {
      expect(PINNED.some((pinned) => pinned === path)).toBe(true);
      expect(existsSync(join(REPO, path))).toBe(true);
    }
  });
});
