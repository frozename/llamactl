import { Database } from "bun:sqlite";

import { defaultProvenanceReaders, HF_COMMIT_RE } from "../perf/provenance.js";
import { matrixExclusiveGroup, matrixLaunchRefusal } from "./launch-gate.js";
import { renderCsvReport, renderMarkdownReport } from "./report.js";
import { runMatrix } from "./runner.js";
import { listCellRows, listMatrixProvenance } from "./store.js";
import {
  EVAL_ENGINES,
  type EvalEngine,
  isExternalOnlyEngine,
  type ModelSpec,
  type WorkloadEval,
} from "./types.js";
import { codeHumanevalWorkload } from "./workloads/code-humaneval.js";
import { codeMbppWorkload } from "./workloads/code-mbpp.js";
import {
  kvWarmBenchWorkload,
  parseKvWarmBenchRunArgs,
  runKvWarmBench,
} from "./workloads/kv-warm-bench.js";
import { memoryEfficacy4wayBalancedWorkload } from "./workloads/memory-efficacy-4way-balanced.js";
import { memoryEfficacy4wayWorkload } from "./workloads/memory-efficacy-4way.js";
import { memoryEfficacyBinaryWorkload } from "./workloads/memory-efficacy-binary.js";
import { memoryRecallWorkload } from "./workloads/memory-recall.js";
import { projectBriefGenWorkload } from "./workloads/project-brief-gen.js";
import {
  reasoningArcWorkload,
  reasoningGsm8kWorkload,
  reasoningMmluProWorkload,
} from "./workloads/reasoning-mc.js";
import { taskRefinerRubricWorkload } from "./workloads/task-refiner-rubric.js";
import { toolCallGrammarWorkload } from "./workloads/tool-call-grammar.js";

export interface MatrixCliArgs {
  modelsPath: string;
  workloadsArg: string;
  outDb: string;
  concurrency: number;
  report?: "md" | "csv" | "both";
  reportOut?: string;
  runId?: string;
  reportAllRuns: boolean;
  corpusOverrides?: Map<string, string>;
}

export function parseCorpusOverrides(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of raw.split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0 || eq === trimmed.length - 1) {
      throw new Error(`--corpus-override entry must be workload=path, got: ${trimmed}`);
    }
    const workload = trimmed.slice(0, eq).trim();
    const path = trimmed.slice(eq + 1).trim();
    if (!workload || !path) {
      throw new Error(`--corpus-override entry must be workload=path, got: ${trimmed}`);
    }
    if (out.has(workload)) {
      throw new Error(`--corpus-override has duplicate entry for workload: ${workload}`);
    }
    out.set(workload, path);
  }
  return out;
}

function parseReportFormat(raw: string | undefined): MatrixCliArgs["report"] {
  if (raw === undefined || raw === "md" || raw === "csv" || raw === "both") {
    return raw;
  }
  throw new Error(`unknown report format: ${raw}`);
}

const MATRIX_RUN_VALUED_FLAGS = new Set([
  "--models",
  "--workloads",
  "--out-db",
  "--concurrency",
  "--report",
  "--report-out",
  "--run-id",
  "--corpus-override",
]);
const MATRIX_RUN_BOOLEAN_FLAGS = new Set(["--report-all-runs"]);

// #521: a blank --out-db opens a temporary sqlite db that keeps nothing after
// the run, a blank --run-id stores cells under "" so the report filter matches
// every run, and a blank --report-out is otherwise refused only after the
// cells are written.
const MATRIX_RUN_NON_BLANK_FLAGS = new Set(["--out-db", "--run-id", "--report-out"]);

// #521: strict argument walk. Only the separate `--flag value` form is read,
// so `--flag=value` spellings are refused as unknown flags.
function readMatrixRunFlag(argv: string[], index: number): number {
  const tok = argv[index] ?? "";
  if (!tok.startsWith("--")) {
    throw new Error(`unexpected argument '${tok}'`);
  }
  const valued = MATRIX_RUN_VALUED_FLAGS.has(tok);
  if (!valued && !MATRIX_RUN_BOOLEAN_FLAGS.has(tok)) {
    throw new Error(`unknown flag '${tok}'`);
  }
  if (!valued) {
    return index + 1;
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new Error(`missing value for ${tok}`);
  }
  if (MATRIX_RUN_NON_BLANK_FLAGS.has(tok) && next.trim() === "") {
    throw new Error(`missing value for ${tok}`);
  }
  // The other valued flags still accept an empty value as given.
  return index + 2;
}

function assertMatrixRunFlags(argv: string[]): void {
  const seen = new Set<string>();
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i] ?? "";
    const next = readMatrixRunFlag(argv, i);
    if (seen.has(tok)) {
      throw new Error(`${tok} given more than once`);
    }
    seen.add(tok);
    i = next;
  }
}

export function parseArgs(argv: string[]): MatrixCliArgs {
  assertMatrixRunFlags(argv);
  const readArg = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const modelsPath = readArg("--models");
  const workloadsArg = readArg("--workloads");
  const outDb = readArg("--out-db") ?? "packages/eval/results/matrix.db";
  const concurrencyRaw = readArg("--concurrency");
  const report = parseReportFormat(readArg("--report"));
  const reportOut = readArg("--report-out");
  const runId = readArg("--run-id");
  const reportAllRuns = argv.includes("--report-all-runs");
  const corpusOverrideRaw = readArg("--corpus-override");
  const concurrency = concurrencyRaw ? Number.parseInt(concurrencyRaw, 10) : 1;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new Error("--concurrency must be an integer between 1 and 8");
  }
  if (runId && reportAllRuns) {
    throw new Error("--run-id and --report-all-runs are mutually exclusive");
  }
  if (!modelsPath || !workloadsArg) {
    throw new Error(
      "usage: --models <json> --workloads <names> [--out-db <path>] [--concurrency <1-8>] (default packages/eval/results/matrix.db)",
    );
  }
  const corpusOverrides = corpusOverrideRaw ? parseCorpusOverrides(corpusOverrideRaw) : undefined;
  return {
    modelsPath,
    workloadsArg,
    outDb,
    concurrency,
    reportAllRuns,
    ...(report !== undefined ? { report } : {}),
    ...(reportOut !== undefined ? { reportOut } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(corpusOverrides !== undefined ? { corpusOverrides } : {}),
  };
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isValidRequiredField(field: keyof ModelSpec, value: unknown): boolean {
  if (field === "port") return typeof value === "number";
  if (field === "extra_args") return isStringArray(value);
  return typeof value === "string";
}

type OptionalModelSpecField = keyof Pick<
  ModelSpec,
  "binary" | "start_args" | "managed" | "structured_outputs_supported"
>;

function isValidOptionalField(field: OptionalModelSpecField, value: unknown): boolean {
  if (value === undefined) return true;
  if (field === "binary") return typeof value === "string";
  if (field === "start_args") return isStringArray(value);
  return typeof value === "boolean";
}

function isValidQuarantineField(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null) return false;
  const reason = (value as Record<string, unknown>)["reason"];
  return typeof reason === "string" && reason.trim().length > 0;
}

function isEvalEngine(value: string): value is EvalEngine {
  return (EVAL_ENGINES as readonly string[]).includes(value);
}

function parseEngine(value: unknown): EvalEngine {
  if (value === undefined) return "llamacpp";
  if (typeof value !== "string") {
    throw new Error(`invalid ModelSpec: unknown engine ${JSON.stringify(value)}`);
  }
  if (!isEvalEngine(value)) {
    throw new Error(`invalid ModelSpec: unknown engine ${value}`);
  }
  return value;
}

function assertEngineNotManaged(engine: EvalEngine, managed: unknown): void {
  if (isExternalOnlyEngine(engine) && managed === true) {
    throw new Error(
      `invalid ModelSpec: engine ${engine} is not managed by eval; set managed=false and run the server externally`,
    );
  }
}

function validateModelSpec(value: unknown): ModelSpec {
  if (typeof value !== "object" || value === null) {
    throw new Error("invalid ModelSpec: missing/bad field name");
  }
  const spec = value as Record<string, unknown>;
  const engine = parseEngine(spec["engine"]);
  const modelPathField: keyof ModelSpec = engine === "omlx" ? "mlx_model_dir" : "gguf_path";
  const required: (keyof ModelSpec)[] = [
    "name",
    modelPathField,
    "quant",
    "family",
    "size_params",
    "host",
    "port",
    "extra_args",
  ];
  for (const field of required) {
    if (!isValidRequiredField(field, spec[field])) {
      throw new Error(`invalid ModelSpec: missing/bad field ${field}`);
    }
  }
  const optional: OptionalModelSpecField[] = [
    "binary",
    "start_args",
    "managed",
    "structured_outputs_supported",
  ];
  for (const field of optional) {
    if (!isValidOptionalField(field, spec[field])) {
      throw new Error(`invalid ModelSpec: missing/bad field ${field}`);
    }
  }
  assertEngineNotManaged(engine, spec["managed"]);
  if (!isValidQuarantineField(spec["quarantined"])) {
    throw new Error(
      "invalid ModelSpec: quarantined must be { reason: <non-empty string> } when present",
    );
  }
  const hfRevision = spec["hf_revision"];
  if (
    hfRevision !== undefined &&
    (typeof hfRevision !== "string" || !HF_COMMIT_RE.test(hfRevision))
  ) {
    throw new Error(
      "invalid ModelSpec: hf_revision must be a 40-character lowercase hex commit hash",
    );
  }
  return spec as unknown as ModelSpec;
}

/**
 * Fail-closed check: if ANY entry in a loaded models list is marked
 * `quarantined`, refuse the whole spec file with a non-zero exit and an
 * explicit message. The alternative (letting the run proceed and record
 * error cells for missing binaries) silently loses the A/B — a quarantined
 * spec's original binary is gone, and we must not swap it for a surviving
 * one behind the operator's back.
 */
export function assertNoQuarantinedModels(models: readonly ModelSpec[], sourcePath: string): void {
  const quarantined = models.filter((m) => m.quarantined !== undefined);
  if (quarantined.length === 0) return;
  const lines = quarantined.map(
    (m) => `  - ${m.name}: ${m.quarantined?.reason ?? "(no reason recorded)"}`,
  );
  throw new Error(
    `refusing to run quarantined models spec ${sourcePath}: ` +
      `${String(quarantined.length)} entr${quarantined.length === 1 ? "y is" : "ies are"} ` +
      `quarantined and cannot be executed:\n${lines.join("\n")}`,
  );
}

/** #521: matrix_runs, matrix_cell_row_details and matrix_provenance are keyed by
 *  (run_id, model_name), so two entries with one name would silently overwrite each
 *  other's cells and provenance (e.g. one GGUF named once per engine). */
export function assertUniqueModelNames(models: readonly ModelSpec[], sourcePath: string): void {
  const seen = new Set<string>();
  const dups: string[] = [];
  for (const m of models) {
    if (seen.has(m.name) && !dups.includes(m.name)) dups.push(m.name);
    seen.add(m.name);
  }
  if (dups.length === 0) return;
  throw new Error(
    `refusing to run models spec ${sourcePath}: duplicate model names ${dups.join(", ")}; ` +
      "matrix cells and provenance are keyed by run id and model name, so a later entry would overwrite an earlier one",
  );
}

function getKnownWorkloads(): Record<string, WorkloadEval> {
  return {
    "code-humaneval": codeHumanevalWorkload,
    "code-mbpp": codeMbppWorkload,
    "kv-warm-bench": kvWarmBenchWorkload,
    "memory-efficacy-binary": memoryEfficacyBinaryWorkload,
    "memory-efficacy-4way": memoryEfficacy4wayWorkload,
    "memory-efficacy-4way-balanced": memoryEfficacy4wayBalancedWorkload,
    "memory-recall": memoryRecallWorkload,
    "project-brief-gen": projectBriefGenWorkload,
    "reasoning-arc": reasoningArcWorkload,
    "reasoning-gsm8k": reasoningGsm8kWorkload,
    "reasoning-mmlu-pro": reasoningMmluProWorkload,
    "task-refiner-rubric": taskRefinerRubricWorkload,
    "tool-call-grammar": toolCallGrammarWorkload,
  };
}

export async function loadModels(modelsPath: string): Promise<ModelSpec[]> {
  const models = ((await Bun.file(modelsPath).json()) as unknown[]).map(validateModelSpec);
  if (models.length === 0) {
    throw new Error(`--models points to an empty list (${modelsPath}); nothing to bench`);
  }
  assertNoQuarantinedModels(models, modelsPath);
  assertUniqueModelNames(models, modelsPath);
  return models;
}

function resolveWorkloads(
  workloadsArg: string,
  corpusOverrides: Map<string, string> | undefined,
): WorkloadEval[] {
  const knownWorkloads = getKnownWorkloads();
  const workloads = workloadsArg.split(",").map((name) => {
    const workload = knownWorkloads[name];
    if (!workload) {
      throw new Error(`unknown workload: ${name}`);
    }
    return workload;
  });
  if (corpusOverrides) {
    const requested = new Set(workloads.map((w) => w.name));
    for (const overrideName of corpusOverrides.keys()) {
      if (!requested.has(overrideName)) {
        throw new Error(
          `--corpus-override references workload ${overrideName} which is not in --workloads`,
        );
      }
    }
  }
  return workloads;
}

export async function writeReport(opts: {
  report: "md" | "csv" | "both";
  reportOut: string | undefined;
  db: Database;
  runId: string;
  reportAllRuns: boolean;
}): Promise<void> {
  if (!opts.reportOut) {
    throw new Error("--report-out is required when --report is set");
  }
  const cells = opts.reportAllRuns
    ? listCellRows(opts.db)
    : listCellRows(opts.db, { run_id: opts.runId });
  const provenance = listMatrixProvenance(
    opts.db,
    opts.reportAllRuns ? {} : { run_id: opts.runId },
  );
  const reportOpts = opts.reportAllRuns ? { provenance } : { runId: opts.runId, provenance };
  if (opts.report === "md") {
    await Bun.write(opts.reportOut, renderMarkdownReport(cells, reportOpts));
    return;
  }
  if (opts.report === "csv") {
    await Bun.write(opts.reportOut, renderCsvReport(cells, reportOpts));
    return;
  }
  await Bun.write(`${opts.reportOut}.md`, renderMarkdownReport(cells, reportOpts));
  await Bun.write(`${opts.reportOut}.csv`, renderCsvReport(cells, reportOpts));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "run" && argv[1] === "kv-warm-bench") {
    const args = parseKvWarmBenchRunArgs(argv.slice(2));
    const result = await runKvWarmBench(args);
    process.stdout.write(`kv-warm-bench wrote ${result.outputPath}\n`);
    return;
  }

  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(
      "usage: --models <json> --workloads <names> --out-db <path> [--concurrency <1-8>] [--report md|csv|both] [--report-out <path>] [--corpus-override workload=path[,...]]",
    );
    process.stdout.write(
      "   or: run kv-warm-bench --model <name> [--proxy <url>] [--temperature <n>] [--max-tokens <n>] [--frontiers <csv>] [--warm-runs <n>] [--data-root <path>] [--out <path>]",
    );
    return;
  }
  const {
    modelsPath,
    workloadsArg,
    outDb,
    concurrency,
    report,
    reportOut,
    runId,
    reportAllRuns,
    corpusOverrides,
  } = parseArgs(process.argv.slice(2));

  const models = await loadModels(modelsPath);
  const workloads = resolveWorkloads(workloadsArg, corpusOverrides);

  const db = new Database(outDb);
  const result = await runMatrix({
    models,
    workloads,
    db,
    concurrency,
    provenanceReaders: defaultProvenanceReaders(),
    launchRefusal: matrixLaunchRefusal,
    exclusiveGroupOf: matrixExclusiveGroup,
    ...(runId !== undefined ? { runId } : {}),
    ...(corpusOverrides !== undefined ? { corpusOverrides } : {}),
  });
  if (report) {
    await writeReport({ report, reportOut, db, runId: result.runId, reportAllRuns });
  }
  process.stdout.write(`runId=${result.runId} cellsWritten=${String(result.cellsWritten)}\n`);
  if (reportAllRuns) {
    process.stdout.write("report-mode=all-runs\n");
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
