import type { ModelClass } from "@llamactl/core";

import {
  bench,
  build,
  catalog,
  ctx,
  env as envMod,
  target as targetMod,
  workloadRuntime,
} from "@llamactl/core";
import { defaultResidencyStorePath, exclusiveGroupLaunchRefusal } from "@llamactl/remote";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  getGlobals,
  getNodeClient,
  isLocalDispatch,
  matchDoneEvent,
  subscribeRemote,
} from "../dispatcher.js";
import { realpathSync } from "../safe-fs.js";
import { runBenchSchedule } from "./bench-schedule.js";

export { __resetBenchScheduleTestSeams, __setBenchScheduleTestSeams } from "./bench-schedule.js";

const USAGE = `Usage: llamactl bench <subcommand>

Subcommands:
  show <target>             Print the latest tuned bench record for the target.
                            target may be a named preset (best, vision, fast,
                            balanced, qwen, qwen27, etc.), a rel path, or
                            'current' (default) to use LOCAL_AI_SOURCE_MODEL.
                            When the target rel's effective stage (catalog stage
                            with qualification pin/applied overrides, #518) is
                            experimental or degraded, a final
                            'qualification=<stage>' line follows launch_args.
                            The stage is the current one, not the stage at
                            record time.

  history [target]          Print the 20 most recent bench-history rows.
                            target 'all' (default) shows every model; any
                            other value filters to that rel.
                            When a row's rel has an effective stage (catalog
                            stage with qualification pin/applied overrides,
                            #518) of experimental or degraded, the row ends with
                            '| qualification=<stage>'. The stage is the current
                            one, not the stage at record time.

  compare [class] [scope]   Side-by-side view of tuned bench + vision rows for
                            every catalog entry. class and scope default to 'all'.
                            A 'vision=' continuation line is emitted under any
                            row that has a recorded vision bench. A row whose rel is
                            experimental or degraded (catalog stage with
                            qualification pin/applied overrides, #518) ends with
                            'qualification=experimental' or 'qualification=degraded',
                            the stage /v1/models flags; the order is unchanged.

  preset <target> [auto|text|vision] [--json]
                            Sweep llama-bench across the three canonical
                            profiles (default / throughput / conservative) and
                            save the fastest as the tuned record for the
                            target. --json emits the structured result. When
                            the saved rel's routing stage (catalog stage with
                            qualification pin/applied overrides, #518) is
                            experimental or degraded, a final
                            'qualification=<stage>' line follows and --json
                            carries qualificationStage. The stage is read from
                            this machine's catalog and overrides file, also
                            with --node. Signal only.

  vision <target> [--json]  Run the real multimodal bench via llama-mtmd-cli
                            on the target's mmproj sibling and record the
                            timings into bench-vision.tsv. --json emits JSON.
                            When the saved rel's routing stage (catalog stage
                            with qualification pin/applied overrides, #518) is
                            experimental or degraded, a final
                            'qualification=<stage>' line follows and --json
                            carries qualificationStage. The stage is read from
                            this machine's catalog and overrides file, also
                            with --node. Signal only.

  schedule <list|add|rm|toggle|status|kick|run>
                            Recurring benches stored on the control plane.
                            'run' hosts the tick loop in the foreground
                            (opt-in; drive it with launchd/systemd). See
                            'llamactl bench schedule --help'.
`;

function printShow(opts: {
  machine: string;
  rel: string;
  mode: string;
  ctx: string;
  build: string;
  profile: string;
  gen_ts: number | string;
  prompt_ts: number | string;
  updated_at: string;
  launch_args: string;
  qualification?: string | null;
}): void {
  const {
    machine,
    rel,
    mode,
    ctx,
    build,
    profile,
    gen_ts,
    prompt_ts,
    updated_at,
    launch_args,
    qualification,
  } = opts;
  const lines = [
    `machine=${machine}`,
    `model=${rel}`,
    `mode=${mode}`,
    `ctx=${ctx}`,
    `build=${build}`,
    `profile=${profile}`,
    `gen_tps=${String(gen_ts)}`,
    `prompt_tps=${String(prompt_ts)}`,
    `updated_at=${updated_at}`,
    `launch_args=${launch_args}`,
  ];
  if (qualification) lines.push(`qualification=${qualification}`);
  lines.push("");
  process.stdout.write(lines.join("\n"));
}

// eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
async function runShow(args: string[]): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }

  const target = args[0] ?? "current";
  const rel = targetMod.resolveTarget(target);
  if (!rel) {
    process.stderr.write(`Unknown model target: ${target}\n`);
    return 1;
  }

  const resolved = envMod.resolveEnv();
  const stage = qualificationFlag(workloadRuntime.catalogQualificationStages(resolved).get(rel));
  const rows = bench.readBenchProfiles(bench.benchProfileFile(resolved));
  const mode = bench.defaultModeForRel(rel, resolved);
  const ctxValue = ctx.ctxForModel(rel, resolved);
  const buildId = build.resolveBuildId(resolved);
  const machine = bench.machineLabel(resolved);

  const row = bench.findLatestProfile(rows, {
    machine,
    rel,
    mode,
    ctx: ctxValue,
    build: buildId,
  });
  if (row) {
    printShow({
      machine: row.machine,
      rel: row.rel,
      mode: row.mode,
      ctx: row.ctx,
      build: row.build,
      profile: row.profile,
      gen_ts: row.gen_ts,
      prompt_ts: row.prompt_ts,
      updated_at: row.updated_at,
      launch_args: bench.serverProfileArgs(row.profile),
      qualification: stage,
    });
    return 0;
  }

  const legacy = bench.findLegacyProfile(rows, rel);
  if (legacy) {
    printShow({
      machine: "legacy",
      rel: legacy.rel,
      mode: "legacy",
      ctx: "legacy",
      build: "legacy",
      profile: legacy.profile,
      gen_ts: legacy.gen_ts,
      prompt_ts: legacy.prompt_ts,
      updated_at: legacy.updated_at,
      launch_args: bench.serverProfileArgs(legacy.profile),
      qualification: stage,
    });
    return 0;
  }

  process.stdout.write(`No tuned launch profile recorded for ${rel}\n`);
  return 1;
}

// eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
async function runHistory(args: string[]): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }

  const targetArg = args[0] ?? "all";
  const resolved = envMod.resolveEnv();
  const rows = bench.readBenchHistory(bench.benchHistoryFile(resolved));
  const stages = workloadRuntime.catalogQualificationStages(resolved);

  let filterRel: string | null = null;
  if (targetArg !== "all" && targetArg !== "") {
    const rel = targetMod.resolveTarget(targetArg);
    if (!rel) {
      process.stderr.write(`Unknown model target: ${targetArg}\n`);
      return 1;
    }
    filterRel = rel;
  }

  const lines = collectHistoryLines(rows, filterRel, stages);

  if (lines.length === 0 && rows.current.length === 0 && rows.legacy.length === 0) {
    process.stdout.write("No benchmark history recorded yet\n");
    return 1;
  }

  lines.sort((a, b) => a.updated_at.localeCompare(b.updated_at));
  const tail = lines.slice(-20);
  for (const line of tail) process.stdout.write(`${line.text}\n`);
  return 0;
}

// Historical shell output interleaves current and legacy rows in their
// file order (which is append order, close enough to chronological) and
// tail-20s the result. Mirror that by walking both lists once per line
// in the source file — but since readBenchHistory split them, we merge
// back by taking the last 20 across both, preserving temporal order by
// updated_at.
type HistoryLine = { updated_at: string; text: string };

function collectHistoryLines(
  rows: ReturnType<typeof bench.readBenchHistory>,
  filterRel: string | null,
  stages: ReadonlyMap<string, string>,
): HistoryLine[] {
  const lines: HistoryLine[] = [];
  const suffixFor = (rel: string): string => {
    const stage = qualificationFlag(stages.get(rel));
    return stage === null ? "" : ` | qualification=${stage}`;
  };
  for (const r of rows.current) {
    if (filterRel && r.rel !== filterRel) continue;
    lines.push({
      updated_at: r.updated_at,
      text: `${r.updated_at} | ${r.machine} | model=${r.rel} | mode=${r.mode} | ctx=${r.ctx} | build=${r.build} | profile=${r.profile} | gen_tps=${r.gen_ts} | prompt_tps=${r.prompt_ts} | launch_args=${r.launch_args}${suffixFor(r.rel)}`,
    });
  }
  for (const r of rows.legacy) {
    if (filterRel && r.rel !== filterRel) continue;
    lines.push({
      updated_at: r.updated_at,
      text: `${r.updated_at} | legacy | model=${r.rel} | profile=${r.profile} | gen_tps=${r.gen_ts} | prompt_tps=${r.prompt_ts} | launch_args=${r.launch_args}${suffixFor(r.rel)}`,
    });
  }
  return lines;
}

function padRight(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

type Tuned = NonNullable<bench.BenchCompareRow["tuned"]>;

function splitCompareRows(rows: bench.BenchCompareRow[]): {
  sortable: { row: bench.BenchCompareRow; tuned: Tuned }[];
  missing: bench.BenchCompareRow[];
} {
  const sortable: { row: bench.BenchCompareRow; tuned: Tuned }[] = [];
  const missing: bench.BenchCompareRow[] = [];
  for (const row of rows) {
    if (row.tuned) sortable.push({ row, tuned: row.tuned });
    else missing.push(row);
  }
  return { sortable, missing };
}

function compareTunedRows(a: { tuned: Tuned }, b: { tuned: Tuned }): number {
  const ga = Number.parseFloat(a.tuned.gen_tps);
  const gb = Number.parseFloat(b.tuned.gen_tps);
  if (gb !== ga) return gb - ga;
  const pa = Number.parseFloat(a.tuned.prompt_tps);
  const pb = Number.parseFloat(b.tuned.prompt_tps);
  return pb - pa;
}

/**
 * The two routing-relevant stages (#518): /v1/models excludes an experimental
 * rel except on an exact pin and demotes a degraded one, so every bench view
 * surfaces exactly those two and leaves every other stage silent.
 */
function qualificationFlag(stage: string | undefined): string | null {
  return stage === "experimental" || stage === "degraded" ? stage : null;
}

/**
 * The saved-rel stage read for the bench preset and vision reports (#518),
 * read unwrapped like `bench current`: the catalog and overrides readers
 * already swallow unreadable or malformed files.
 */
function savedRelQualification(rel: string): string | null {
  return qualificationFlag(
    workloadRuntime.catalogQualificationStages(envMod.resolveEnv()).get(rel),
  );
}

export function qualificationSuffix(row: bench.BenchCompareRow): string {
  const stage = qualificationFlag(row.qualificationStage);
  return stage === null ? "" : ` qualification=${stage}`;
}

function printTunedCompareRow(row: bench.BenchCompareRow, tuned: Tuned): void {
  const label = padRight(row.label, 24);
  const cls = padRight(row.class, 11);
  const scope = padRight(row.scope, 16);
  const gen = padRight(tuned.gen_tps, 10);
  const prompt = padRight(tuned.prompt_tps, 10);
  const profile = padRight(tuned.profile, 12);
  const mode = padRight(row.mode, 6);
  const ctx = padRight(row.ctx, 6);
  const installed = padRight(row.installed ? "yes" : "no", 3);
  process.stdout.write(
    `${label} class=${cls} scope=${scope} gen=${gen} prompt=${prompt} tuned=${profile} mode=${mode} ctx=${ctx} installed=${installed} model=${row.rel}${qualificationSuffix(row)}\n`,
  );
  if (row.vision) {
    const pad = padRight("", 24);
    const loadMs = padRight(row.vision.load_ms, 7);
    const encodeMs = padRight(row.vision.image_encode_ms, 5);
    const vPrompt = padRight(row.vision.prompt_tps, 9);
    const vGen = padRight(row.vision.gen_tps, 9);
    process.stdout.write(
      `${pad} vision=         load_ms=${loadMs} encode_ms=${encodeMs} prompt_tps=${vPrompt} gen_tps=${vGen} updated=${row.vision.updated_at}\n`,
    );
  }
}

function printMissingBenchmarks(missing: bench.BenchCompareRow[]): void {
  if (missing.length === 0) return;
  process.stdout.write("\nmissing_benchmarks:\n");
  for (const row of missing) {
    const label = padRight(row.label, 24);
    const cls = padRight(row.class, 11);
    const scope = padRight(row.scope, 16);
    const mode = padRight(row.mode, 6);
    const ctx = padRight(row.ctx, 6);
    const installed = padRight(row.installed ? "yes" : "no", 3);
    process.stdout.write(
      `${label} class=${cls} scope=${scope} mode=${mode} ctx=${ctx} installed=${installed} model=${row.rel}${qualificationSuffix(row)}\n`,
    );
  }
}

// eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
async function runCompare(args: string[]): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }

  const classFilter = (args[0] ?? "all") as BenchCompareClassFilter;
  const scopeFilter = args[1] ?? "all";

  const rows = bench.benchCompare({ classFilter, scopeFilter });
  if (rows.length === 0) {
    process.stdout.write(`class=${classFilter} scope=${scopeFilter}\n`);
    return 0;
  }

  // If no row has a tuned record at all, the shell exits 1 with a "No tuned
  // launch profiles recorded yet" message. Match that behaviour.
  if (!bench.hasAnyTunedRecord(rows)) {
    process.stdout.write("No tuned launch profiles recorded yet\n");
    return 1;
  }

  process.stdout.write(`class=${classFilter} scope=${scopeFilter}\n`);

  const { sortable, missing } = splitCompareRows(rows);
  sortable.sort(compareTunedRows);

  for (const { row, tuned } of sortable) {
    printTunedCompareRow(row, tuned);
  }

  printMissingBenchmarks(missing);

  return 0;
}

type BenchCompareClassFilter = ModelClass | "all";

function forwardBenchEvent(e: bench.BenchEvent): void {
  if (e.type === "stderr" || e.type === "stdout") {
    process.stderr.write(`${e.line}\n`);
  } else if (e.type === "start") {
    process.stderr.write(`$ ${e.command} ${e.args.join(" ")}\n`);
  } else if (e.type === "profile-start") {
    process.stderr.write(`-- profile=${e.profile} --\n`);
  } else if (e.type === "profile-done") {
    process.stderr.write(
      `-- profile=${e.profile} gen_ts=${e.gen_ts} prompt_ts=${e.prompt_ts} --\n`,
    );
  } else if (e.type === "profile-fail") {
    process.stderr.write(`-- profile=${e.profile} failed (code=${String(e.code)}) --\n`);
  }
}

interface BenchRunArgs {
  positional: string[];
  json: boolean;
}

/** Shared --json / --help / positional parsing for `bench preset` and `bench vision`. */
function parseBenchRunArgs(args: string[]): BenchRunArgs | { exit: number } {
  const positional: string[] = [];
  let json = false;
  for (const arg of args) {
    if (arg === "--json") json = true;
    else if (arg === "-h" || arg === "--help") {
      process.stdout.write(USAGE);
      return { exit: 0 };
    } else if (arg.startsWith("--")) {
      process.stderr.write(`Unknown flag: ${arg}\n`);
      return { exit: 1 };
    } else positional.push(arg);
  }
  return { positional, json };
}

/**
 * Canonical rel under the models root for a resolved target, the same lexical
 * rule as `evalSandboxLaunchRel` (#1087). Deliberately lexical with no
 * realpath: `./`, `//` and interior `..` spellings that stay inside the root
 * collapse to the canonical rel; a spelling that escapes the root keeps its
 * raw form. The gate falls back to the real path under the real models root
 * after both lexical candidates miss, and a real path that escapes the root
 * is ignored, as in eval run (#1338).
 */
function benchLaunchGateRel(rel: string): string {
  const root = envMod.resolveEnv().LLAMA_CPP_MODELS;
  if (!root) return rel;
  const canon = relative(resolve(root), resolve(join(root, rel)));
  return canon !== "" && canon !== ".." && !canon.startsWith(`..${sep}`) && !isAbsolute(canon)
    ? canon
    : rel;
}

/**
 * Real rel under the real models root for a resolved target, the same rule as
 * `evalSandboxLaunchRealRel` (#1338). Null when the root is unset, either
 * path fails to resolve, or the real path escapes the root.
 */
function benchLaunchRealRel(rel: string): string | null {
  const root = envMod.resolveEnv().LLAMA_CPP_MODELS;
  if (!root) return null;
  try {
    const realRoot = realpathSync(resolve(root));
    // The same path core benchPreset/benchVision launch (join(LLAMA_CPP_MODELS, rel)).
    const real = realpathSync(resolve(join(root, rel)));
    const out = relative(realRoot, real);
    return out !== "" && out !== ".." && !out.startsWith(`..${sep}`) && !isAbsolute(out)
      ? out
      : null;
  } catch {
    return null;
  }
}

/**
 * Exclusive-group gate for a bench launch (#517). Resolves `<target>`
 * with `resolveTarget`, canonicalizes that rel under `LLAMA_CPP_MODELS` before
 * the catalog lookup and delegates to `exclusiveGroupLaunchRefusal` with the
 * local store, so the refusal names the canonicalized rel. A canonical spelling
 * that misses still falls back to the raw spelling, so a custom catalog row
 * keyed on the raw form matches. The gate falls back to the real path under the
 * real models root after both lexical candidates miss, and a real path that
 * escapes the root is ignored, as in eval run (#1338). An unresolvable target
 * or a rel with no catalog row returns null, so the bench launches as before;
 * a node with no store file launches as before.
 */
export function benchLaunchRefusal(target: string, lease?: bench.BenchLease): string | null {
  const rel = targetMod.resolveTarget(target);
  if (rel === null) return null;
  const gateRel = benchLaunchGateRel(rel);
  const lexicalCandidates = gateRel === rel ? [rel] : [gateRel, rel];
  for (const candidate of lexicalCandidates) {
    const entry = catalog.findByRel(candidate);
    if (entry) {
      return exclusiveGroupLaunchRefusal(
        {
          id: candidate,
          group: entry.residencyGroup,
          storePath: defaultResidencyStorePath(),
        },
        lease,
      );
    }
  }
  const real = benchLaunchRealRel(rel);
  if (real !== null && !lexicalCandidates.includes(real)) {
    const entry = catalog.findByRel(real);
    if (entry) {
      return exclusiveGroupLaunchRefusal(
        {
          id: real,
          group: entry.residencyGroup,
          storePath: defaultResidencyStorePath(),
        },
        lease,
      );
    }
  }
  return null;
}

async function runPresetRemote(
  target: string,
  modeRaw: "auto" | "text" | "vision",
): Promise<Awaited<ReturnType<typeof bench.benchPreset>> | null> {
  try {
    const input: { target: string; mode?: "auto" | "text" | "vision" } = { target };
    if (modeRaw !== "auto") input.mode = modeRaw;
    return await subscribeRemote<bench.BenchEvent, Awaited<ReturnType<typeof bench.benchPreset>>>({
      subscribe: (handlers) => getNodeClient().benchPresetRun.subscribe(input, handlers),
      onEvent: forwardBenchEvent,
      extractDone: matchDoneEvent<Awaited<ReturnType<typeof bench.benchPreset>>>("done-preset"),
    });
  } catch (err) {
    process.stderr.write(
      `bench preset: remote call to '${getGlobals().nodeName ?? ""}' failed: ${(err as Error).message}\n`,
    );
    return null;
  }
}

function reportPresetResult(
  result: Awaited<ReturnType<typeof bench.benchPreset>>,
  json: boolean,
): number {
  if ("error" in result) {
    if (json) process.stdout.write(`${JSON.stringify({ error: result.error }, null, 2)}\n`);
    else process.stderr.write(`${result.error}\n`);
    return 1;
  }
  const stage = savedRelQualification(result.rel);
  if (json) {
    process.stdout.write(
      `${JSON.stringify(stage === null ? result : { ...result, qualificationStage: stage }, null, 2)}\n`,
    );
    return 0;
  }
  process.stdout.write(`Saved tuned launch profile for ${result.rel}\n`);
  process.stdout.write(
    `machine=${result.machine} mode=${result.mode} ctx=${result.ctx} build=${result.build}\n`,
  );
  process.stdout.write(
    `profile=${result.bestProfile} gen_tps=${result.gen_ts} prompt_tps=${result.prompt_ts}\n`,
  );
  if (stage !== null) process.stdout.write(`qualification=${stage}\n`);
  return 0;
}

async function runPreset(args: string[]): Promise<number> {
  const parsed = parseBenchRunArgs(args);
  if ("exit" in parsed) return parsed.exit;
  const target = parsed.positional[0] ?? "current";
  const modeRaw = parsed.positional[1] ?? "auto";
  if (modeRaw !== "auto" && modeRaw !== "text" && modeRaw !== "vision") {
    process.stderr.write(`Unknown bench mode: ${modeRaw}\n`);
    return 1;
  }

  let result: Awaited<ReturnType<typeof bench.benchPreset>>;
  if (isLocalDispatch()) {
    const refusal = benchLaunchRefusal(target);
    if (refusal !== null) {
      process.stderr.write(`bench preset: ${refusal}\n`);
      return 1;
    }
    result = await bench.benchPreset({
      target,
      mode: modeRaw,
      onEvent: forwardBenchEvent,
      launchRefusal: benchLaunchRefusal,
    });
  } else {
    const remote = await runPresetRemote(target, modeRaw);
    if (remote === null) return 1;
    result = remote;
  }
  return reportPresetResult(result, parsed.json);
}

async function runVisionRemote(
  target: string,
): Promise<Awaited<ReturnType<typeof bench.benchVision>> | null> {
  try {
    return await subscribeRemote<bench.BenchEvent, Awaited<ReturnType<typeof bench.benchVision>>>({
      subscribe: (handlers) => getNodeClient().benchVisionRun.subscribe({ target }, handlers),
      onEvent: forwardBenchEvent,
      extractDone: matchDoneEvent<Awaited<ReturnType<typeof bench.benchVision>>>("done-vision"),
    });
  } catch (err) {
    process.stderr.write(
      `bench vision: remote call to '${getGlobals().nodeName ?? ""}' failed: ${(err as Error).message}\n`,
    );
    return null;
  }
}

function reportVisionResult(
  result: Awaited<ReturnType<typeof bench.benchVision>>,
  json: boolean,
): number {
  if ("error" in result) {
    if (json) process.stdout.write(`${JSON.stringify({ error: result.error }, null, 2)}\n`);
    else process.stderr.write(`${result.error}\n`);
    return 1;
  }
  const stage = savedRelQualification(result.rel);
  if (json) {
    process.stdout.write(
      `${JSON.stringify(stage === null ? result : { ...result, qualificationStage: stage }, null, 2)}\n`,
    );
    return 0;
  }
  process.stdout.write(`Saved vision bench record for ${result.rel}\n`);
  process.stdout.write(
    `machine=${result.machine} rel=${result.rel} ctx=${result.ctx} build=${result.build}\n`,
  );
  process.stdout.write(
    `load_ms=${result.load_ms} image_encode_ms=${result.image_encode_ms} prompt_tps=${result.prompt_tps} gen_tps=${result.gen_tps}\n`,
  );
  if (stage !== null) process.stdout.write(`qualification=${stage}\n`);
  return 0;
}

async function runVision(args: string[]): Promise<number> {
  const parsed = parseBenchRunArgs(args);
  if ("exit" in parsed) return parsed.exit;
  const target = parsed.positional[0] ?? "current";

  let result: Awaited<ReturnType<typeof bench.benchVision>>;
  if (isLocalDispatch()) {
    const refusal = benchLaunchRefusal(target);
    if (refusal !== null) {
      process.stderr.write(`bench vision: ${refusal}\n`);
      return 1;
    }
    result = await bench.benchVision({
      launchRefusal: benchLaunchRefusal,
      target,
      onEvent: forwardBenchEvent,
    });
  } else {
    const remote = await runVisionRemote(target);
    if (remote === null) return 1;
    result = remote;
  }
  return reportVisionResult(result, parsed.json);
}

export async function runBench(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "show":
      return await runShow(rest);
    case "history":
      return await runHistory(rest);
    case "compare":
      return await runCompare(rest);
    case "preset":
      return await runPreset(rest);
    case "vision":
      return await runVision(rest);
    case "schedule":
      return await runBenchSchedule(rest);
    case undefined:
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(`Unknown bench subcommand: ${sub}\n\n${USAGE}`);
      return 1;
  }
}
