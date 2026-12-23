import type { GttObservation } from "@llamactl/core/resources/memory";
import type {
  EvalEngine,
  EvalProvenance,
  ModelSpec,
  PerfEngineClock,
  PerfRunRow,
  PerfSuiteLoadHooks,
  PerfSuiteOptions,
  PerfSuitePreset,
  PerfSuiteReaderReasons,
  PerfSuiteReaders,
  ProcPidRusage,
  ProvenanceInput,
  ProvenanceReaders,
} from "@llamactl/eval";

import {
  collectEvalProvenance,
  createHttpPerfEngineClient,
  createPerfHostReaders,
  defaultProvenanceReaders,
  EVAL_ENGINES,
  lastCtxSize,
  listPerfRuns,
  mdCell,
  probeEngineSlots,
  resolvePerfSuite,
  runPerfSuite,
} from "@llamactl/eval";
import { Database } from "bun:sqlite";

import type { EvalPerfLaunchDeps } from "./eval-perf-launch.js";

import { existsSync } from "../safe-fs.js";
import { defaultPerfDbPath, HF_COMMIT_RE, servedModelIds } from "./bench-schedule.js";
import {
  createLaunchLoadHooks,
  defaultLaunchDeps,
  LAUNCH_IO_REASON,
  LAUNCH_SLOTS_REASON,
  launchModelSourceEnvRefusal,
  launchRefusal,
  preflightLaunch,
  validateLaunch,
} from "./eval-perf-launch.js";

/**
 * `llamactl eval perf` runs the perf suite against an engine serving at
 * --url. Without --launch it requires the engine to be serving already; with
 * --launch it boots llama-server through the eval matrix lifecycle inside the
 * suite's load hooks, measures cold/warm load, and tears the owned boot down.
 * `__setEvalPerfTestSeams` narrows every side effect so the command stays
 * hermetic under test.
 */

export interface EvalPerfTestSeams {
  runPerfSuite?: (db: Database, opts: PerfSuiteOptions) => Promise<unknown>;
  fetchImpl?: typeof fetch;
  provenanceReaders?: ProvenanceReaders;
  platform?: NodeJS.Platform;
  readFile?: (path: string) => Promise<string>;
  procPidRusage?: ProcPidRusage;
  probeGtt?: () => Promise<GttObservation>;
  clock?: { now(): number };
  launch?: EvalPerfLaunchDeps;
}

let seams: EvalPerfTestSeams = {};

export function __setEvalPerfTestSeams(next: EvalPerfTestSeams): void {
  seams = { ...next };
}

export function __resetEvalPerfTestSeams(): void {
  seams = {};
}

const VALUED_FLAGS: ReadonlySet<string> = new Set([
  "--binary",
  "--ctx",
  "--db",
  "--engine",
  "--flags",
  "--gguf",
  "--hf-revision",
  "--model",
  "--pid",
  "--quant",
  "--run-id",
  "--slots",
  "--suite",
  "--url",
]);

const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["--launch"]);

// These valued flags have no later validation, so a blank value would be
// stored rather than refused: a blank --db opens an anonymous temp store and a
// blank --run-id stores a run no diff can address. The other valued flags
// already refuse an empty value with their own message (--url/--model are required,
// unknown engine, positive-integer pid/ctx/slots, unknown suite, the
// hf-revision commit refusal) and `--flags=` stays an explicit empty
// launch-flag list.
const NON_BLANK_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--binary",
  "--db",
  "--gguf",
  "--quant",
  "--run-id",
]);

type PerfParse = { values: Record<string, string>; launch: boolean } | { error: string };
type ArgParse = { error: null; launch: boolean } | { error: string };

function parsePerfArgv(argv: string[]): PerfParse {
  const values: Record<string, string> = {};
  const rest = [...argv];
  let arg = rest.shift();
  let launch = false;
  while (arg !== undefined) {
    const result = parseSingleArg(arg, rest, values);
    if (result.error !== null) return { error: result.error };
    if (result.launch) {
      if (launch) return { error: "--launch given more than once" };
      launch = true;
    }
    arg = rest.shift();
  }
  return { values, launch };
}

function parseSingleArg(arg: string, rest: string[], values: Record<string, string>): ArgParse {
  if (!arg.startsWith("--")) return { error: `unexpected argument '${arg}'` };
  const eq = arg.indexOf("=");
  const name = eq >= 0 ? arg.slice(0, eq) : arg;
  if (BOOLEAN_FLAGS.has(name)) {
    if (eq >= 0) return { error: `--launch takes no value` };
    return { error: null, launch: true };
  }
  if (!VALUED_FLAGS.has(name)) return { error: `unknown flag '${arg}'` };
  if (Object.hasOwn(values, name)) return { error: `${name} given more than once` };
  const value = eq >= 0 ? arg.slice(eq + 1) : takeSeparateValue(rest);
  if (value === null || isMissingValue(name, value)) {
    return { error: `missing value for ${name}` };
  }
  values[name] = value;
  return { error: null, launch: false };
}

// A separate token that starts with '--' is the next flag, not this flag's
// value, so `--quant --launch` refuses instead of swallowing --launch. An
// inline value may still start with '--' (`--flags=--ctx-size 4096`).
function takeSeparateValue(rest: string[]): string | null {
  const next = rest[0];
  if (next === undefined || next.startsWith("--")) return null;
  rest.shift();
  return next;
}

function isMissingValue(name: string, value: string): boolean {
  return NON_BLANK_VALUE_FLAGS.has(name) && value.trim() === "";
}

function fail(message: string): number {
  process.stderr.write(`eval perf: ${message}\n`);
  return 1;
}

type PositiveInt = { value: number | null; error: string | null };

function parsePositiveInt(raw: string | undefined, flag: string): PositiveInt {
  if (raw === undefined) return { value: null, error: null };
  if (!/^\d+$/.test(raw)) return { value: null, error: `${flag} must be a positive integer` };
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    return { value: null, error: `${flag} must be a positive integer` };
  }
  return { value, error: null };
}

type ReadInts = {
  pid: number | null;
  ctx: number | null;
  slots: number | null;
  error: string | null;
};

function readPositiveInts(values: Record<string, string>, validatePid: boolean): ReadInts {
  const pid = validatePid
    ? parsePositiveInt(values["--pid"], "--pid")
    : { value: null, error: null };
  const ctx = parsePositiveInt(values["--ctx"], "--ctx");
  const slots = parsePositiveInt(values["--slots"], "--slots");
  const error = pid.error ?? ctx.error ?? slots.error;
  if (error !== null) return { pid: null, ctx: null, slots: null, error };
  return { pid: pid.value, ctx: ctx.value, slots: slots.value, error: null };
}

function loopbackFor(url: string): { hostname: string; loopback: boolean } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  // WHATWG URL parsing normalizes IPv4 shorthand ('127.1' -> '127.0.0.1')
  // and brackets IPv6 ('[::1]'), so a literal dotted-quad match is the only
  // 127/8 form left; a prefix match would also accept DNS names such as
  // '127.evil.example'.
  const hostname = parsed.hostname;
  const loopback =
    hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  return { hostname, loopback };
}

function splitFlags(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  return raw.split(/\s+/).filter((token) => token !== "");
}

interface RunInput {
  url: string;
  model: string;
  engine: EvalEngine;
  preset: PerfSuitePreset;
  pid: number | null;
  ctx: number | null;
  slots: number | null;
  loopback: boolean;
  hostname: string;
  flags: readonly string[] | null;
}

type ResolveResult = RunInput | { error: string };

function resolveSuite(id: string): { preset: PerfSuitePreset } | { error: string } {
  try {
    return { preset: resolvePerfSuite(id) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** #521: without --launch, a llamacpp or gufo --flags list declares the serving engine's context size the way matrix provenance reads ModelSpec flags (lastCtxSize). */
function flagsCtx(
  launch: boolean,
  engine: string,
  ctx: number | null,
  flags: readonly string[] | null,
): { ctx: number | null } | { error: string } {
  if (launch || flags === null || (engine !== "llamacpp" && engine !== "gufo")) return { ctx };
  const declared = lastCtxSize(flags);
  if (declared === null) return { ctx };
  if (ctx === null) return { ctx: declared };
  if (ctx !== declared) {
    return {
      error: `--ctx ${String(ctx)} disagrees with the context size ${String(declared)} that --flags declares (--ctx-size/-c); pass one context size`,
    };
  }
  return { ctx };
}

function resolveRunInput(values: Record<string, string>, launch = false): ResolveResult {
  const url = values["--url"];
  const model = values["--model"];
  if (url === undefined || url === "" || model === undefined || model === "") {
    return { error: "--url and --model are required" };
  }
  const engineRaw = values["--engine"] ?? "llamacpp";
  if (!(EVAL_ENGINES as readonly string[]).includes(engineRaw)) {
    return { error: `unknown engine '${engineRaw}' (expected one of ${EVAL_ENGINES.join(", ")})` };
  }
  const location = loopbackFor(url);
  if (location === null) return { error: `invalid --url '${url}'` };
  const hfRevision = values["--hf-revision"];
  if (hfRevision !== undefined && !HF_COMMIT_RE.test(hfRevision)) {
    return { error: "--hf-revision must be a 40-character lowercase hex commit hash" };
  }
  const ints = readPositiveInts(values, !launch);
  if (ints.error !== null) return { error: ints.error };
  if (ints.pid !== null && !location.loopback && !launch) {
    return {
      error: `--pid needs a loopback --url (got ${location.hostname}); host counters are read on this machine`,
    };
  }
  const flags = splitFlags(values["--flags"]);
  const declared = flagsCtx(launch, engineRaw, ints.ctx, flags);
  if ("error" in declared) return { error: declared.error };
  const suite = resolveSuite(values["--suite"] ?? "perf-quick");
  if ("error" in suite) return { error: suite.error };
  return {
    url,
    model,
    engine: engineRaw as EvalEngine,
    preset: suite.preset,
    pid: ints.pid,
    ctx: declared.ctx,
    slots: ints.slots,
    loopback: location.loopback,
    hostname: location.hostname,
    flags,
  };
}

/** #521: with --launch the context size is whatever the launch flags declare, so
 * an absent one is the launched server's own choice, not a missing --ctx. */
function launchCtxReason(launch: boolean, ctx: number | null): string | null {
  if (!launch || ctx !== null) return null;
  return "--launch flags declare no positive --ctx-size/-c; the launched llama-server picks its context size itself";
}

function buildProvenance(
  values: Record<string, string>,
  input: RunInput,
  launch: boolean,
): Promise<EvalProvenance> {
  const reasons: NonNullable<ProvenanceInput["reasons"]> = {};
  if (input.flags === null) {
    reasons.flags = `no --flags given; the launch flags of the engine at ${input.url} are not known`;
  }
  const ctxReason = launchCtxReason(launch, input.ctx);
  if (ctxReason !== null) reasons.ctx = ctxReason;
  return collectEvalProvenance(
    {
      engine: input.engine,
      binary_path: values["--binary"] ?? null,
      gguf_path: values["--gguf"] ?? null,
      quant: values["--quant"] ?? null,
      ctx: input.ctx,
      flags: input.flags,
      ...(values["--hf-revision"] !== undefined ? { hf_revision: values["--hf-revision"] } : {}),
      ...(Object.keys(reasons).length > 0 ? { reasons } : {}),
    },
    seams.provenanceReaders ?? defaultProvenanceReaders(),
  );
}

function linuxGttReader(): () => Promise<GttObservation> {
  return (
    seams.probeGtt ??
    (async (): Promise<GttObservation> => {
      const { probeGpuGtt } = await import("@llamactl/fleet-supervisor");
      return await probeGpuGtt();
    })
  );
}

function hasAnyReader(readers: PerfSuiteReaders): boolean {
  return readers.io !== undefined || readers.peakRss !== undefined || readers.gtt !== undefined;
}

function remoteReasons(url: string): PerfSuiteReaderReasons {
  const perProcess = `engine at ${url} is not on this host; per-process counters need a local engine PID`;
  return {
    io: perProcess,
    peakRss: perProcess,
    gtt: `engine at ${url} is not on this host; GTT counters are read from the local /sys/class/drm`,
  };
}

function hostReaders(
  url: string,
  loopback: boolean,
  pid: number | null | (() => number | null),
): { readers: PerfSuiteReaders | undefined; reasons: PerfSuiteReaderReasons } {
  if (!loopback) return { readers: undefined, reasons: remoteReasons(url) };

  const platform = seams.platform ?? process.platform;
  const host = createPerfHostReaders({
    pid,
    ...(seams.platform !== undefined ? { platform: seams.platform } : {}),
    ...(seams.readFile !== undefined ? { readFile: seams.readFile } : {}),
    ...(seams.procPidRusage !== undefined ? { procPidRusage: seams.procPidRusage } : {}),
  });
  const reasons: PerfSuiteReaderReasons = { ...host.reasons };
  const readers: PerfSuiteReaders = { ...host.readers };
  if (platform === "linux") {
    readers.gtt = linuxGttReader();
  } else {
    reasons.gtt = `GTT counters (/sys/class/drm/card*/device/mem_info_gtt_used) are Linux-only; no GTT reader on ${platform}`;
  }
  return { readers: hasAnyReader(readers) ? readers : undefined, reasons };
}

function printPerfTable(rows: readonly PerfRunRow[]): void {
  process.stdout.write("| metric | status | value | reason |\n");
  for (const row of rows) {
    const value = row.metric.status === "ok" ? String(row.metric.value) : "unavailable";
    const reason = row.metric.status === "unavailable" ? row.metric.reason : "";
    process.stdout.write(
      `| ${mdCell(row.metric_name)} | ${row.metric.status} | ${value} | ${mdCell(reason)} |\n`,
    );
  }
}

type PerfEngineClientLike = ReturnType<typeof createHttpPerfEngineClient>;

interface BuildOptsInput extends RunInput {
  runId: string;
  client: PerfEngineClientLike;
  clock: PerfEngineClock;
  provenance: PerfSuiteOptions["provenance"];
  readers: PerfSuiteReaders | undefined;
  readerReasons: PerfSuiteReaderReasons;
  slots: number | null;
  slotsReason: string | undefined;
  launchHooks: PerfSuiteLoadHooks | undefined;
}

function buildOpts(input: BuildOptsInput): PerfSuiteOptions {
  return {
    ...input.preset,
    run_id: input.runId,
    model_name: input.model,
    client: input.client,
    clock: input.clock,
    provenance: input.provenance,
    readerReasons: input.readerReasons,
    ...(input.launchHooks === undefined
      ? {
          loadReason: `eval perf runs against an engine already serving '${input.model}' at ${input.url}; it does not launch or reload the engine, so cold/warm model-load time is not measured`,
        }
      : { load: input.launchHooks }),
    ...(input.readers !== undefined ? { readers: input.readers } : {}),
    ...(input.ctx !== null ? { ctx: input.ctx } : {}),
    ...(input.slots !== null ? { slots: input.slots } : {}),
    ...(input.slotsReason !== undefined ? { slotsReason: input.slotsReason } : {}),
  };
}

type SlotResolution = { slots: number | null; slotsReason: string | undefined };

function withLaunchIoReason(
  readers: PerfSuiteReaders | undefined,
  reasons: PerfSuiteReaderReasons,
  launch: LaunchHooks | null,
): { readers: PerfSuiteReaders | undefined; reasons: PerfSuiteReaderReasons } {
  if (launch === null || readers?.io === undefined) {
    return { readers, reasons };
  }
  // Drop io for a --launch run: no single engine process spans the suite.
  const { io: _io, ...rest } = readers;
  const droppedReaders: PerfSuiteReaders = Object.keys(rest).length > 0 ? rest : {};
  reasons.io = LAUNCH_IO_REASON;
  return { readers: hasAnyReader(droppedReaders) ? droppedReaders : undefined, reasons };
}

async function resolveSlots(input: RunInput): Promise<SlotResolution> {
  if (input.slots !== null) return { slots: input.slots, slotsReason: undefined };
  if (input.engine !== "llamacpp") {
    return {
      slots: null,
      slotsReason: `engine '${input.engine}' does not advertise a llama-server GET /props slot count; pass --slots <n> to measure c2/c4`,
    };
  }
  const probe = await probeEngineSlots(input.url, {
    ...(seams.fetchImpl !== undefined ? { fetchImpl: seams.fetchImpl } : {}),
  });
  if (probe.slots !== null) return { slots: probe.slots, slotsReason: undefined };
  return {
    slots: null,
    slotsReason: `${probe.reason}; pass --slots <n> to measure c2/c4`,
  };
}

function resolveLaunchSlots(input: RunInput): SlotResolution {
  if (input.slots !== null) return { slots: input.slots, slotsReason: undefined };
  return { slots: null, slotsReason: LAUNCH_SLOTS_REASON };
}

interface LaunchHooks {
  hooks: PerfSuiteLoadHooks;
  pid(): number | null;
  foreign(): boolean;
  failure(): string | null;
  teardown(): Promise<void>;
}

type PreparedLaunch =
  | { ok: false; error: string }
  | { ok: true; spec: ModelSpec; launch: LaunchHooks };

async function prepareLaunch(
  values: Record<string, string>,
  input: RunInput,
): Promise<PreparedLaunch> {
  const validation = validateLaunch(values, {
    engine: input.engine,
    hostname: input.hostname,
    url: input.url,
    flags: input.flags,
    model: input.model,
  });
  if ("error" in validation) return { ok: false, error: validation.error };

  const envRefusal = launchModelSourceEnvRefusal();
  if (envRefusal !== null) return { ok: false, error: envRefusal };

  const refusal = launchRefusal(input.model, validation.spec.gguf_path);
  if (refusal !== null) return { ok: false, error: refusal };

  const preflightError = await preflightLaunch(input.url, seams.fetchImpl ?? fetch);
  if (preflightError !== null) return { ok: false, error: preflightError };

  const deps = seams.launch ?? defaultLaunchDeps();
  return {
    ok: true,
    spec: validation.spec,
    launch: createLaunchLoadHooks(validation.spec, deps),
  };
}

type LaunchContext = { spec: ModelSpec | null; launch: LaunchHooks | null };
type RequestedLaunch = LaunchContext | { error: string };

async function prepareRequestedLaunch(
  enabled: boolean,
  values: Record<string, string>,
  input: RunInput,
): Promise<RequestedLaunch> {
  if (!enabled) return { spec: null, launch: null };
  const prepared = await prepareLaunch(values, input);
  if (!prepared.ok) return { error: prepared.error };
  return { spec: prepared.spec, launch: prepared.launch };
}

function provenanceRunInput(input: RunInput, spec: ModelSpec | null): RunInput {
  if (spec === null) return input;
  const flags = spec.extra_args ?? [];
  return { ...input, flags, ctx: lastCtxSize(flags) };
}

function pidForRun(
  input: RunInput,
  launch: LaunchHooks | null,
): number | null | (() => number | null) {
  return launch === null ? input.pid : (): number | null => launch.pid();
}

function launchExitStatus(launch: LaunchHooks | null, url: string, runId: string): number {
  if (launch === null) return 0;
  if (launch.foreign()) {
    return fail(
      `--launch did not start the engine at ${url}; run ${runId} measured an engine it did not launch`,
    );
  }
  const message = launch.failure();
  if (message !== null) {
    return fail(`--launch failed to start the engine at ${url}: ${message}`);
  }
  return 0;
}

type ServedModelsRead = { payload: unknown } | { error: string };

async function readServedModels(client: PerfEngineClientLike): Promise<ServedModelsRead> {
  try {
    return { payload: await client.listModels() };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// #521: a run id + model pair that is already stored must not be measured
// again into the same rows, so the guard refuses before provenance is
// collected and before the suite (or a --launch boot) runs. It reads through a
// read-only handle, which is why it queries sqlite_master and perf_runs
// directly: listPerfRuns and ensureMatrixSchema both write the schema, and a
// read-only handle refuses that write.
function existingRunRefusal(dbPath: string, runId: string, model: string): string | null {
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const table = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'perf_runs'")
      .get();
    if (table === null) return null;
    const hit = db
      .query("SELECT 1 FROM perf_runs WHERE run_id = ? AND model_name = ? LIMIT 1")
      .get(runId, model);
    if (hit === null) return null;
    return `run '${runId}' already has perf rows for model '${model}' in ${dbPath}; pass a new --run-id`;
  } finally {
    db.close();
  }
}

async function resolveSlotsForRun(input: RunInput, launch: boolean): Promise<SlotResolution> {
  if (launch) return resolveLaunchSlots(input);
  return await resolveSlots(input);
}

export async function runEvalPerf(argv: string[]): Promise<number> {
  const parsed = parsePerfArgv(argv);
  if ("error" in parsed) return fail(parsed.error);
  const values = parsed.values;

  const resolved = resolveRunInput(values, parsed.launch);
  if ("error" in resolved) return fail(resolved.error);

  const clock: PerfEngineClock = seams.clock ?? { now: () => performance.now() };
  const client = createHttpPerfEngineClient(resolved.url, {
    clock,
    model: resolved.model,
    ...(seams.fetchImpl !== undefined ? { fetchImpl: seams.fetchImpl } : {}),
  });
  const runId = values["--run-id"] ?? `perf-${resolved.model}-${new Date().toISOString()}`;
  const dbPath = values["--db"] ?? defaultPerfDbPath();

  const launchContext = await prepareRequestedLaunch(parsed.launch, values, resolved);
  if ("error" in launchContext) return fail(launchContext.error);

  if (!parsed.launch) {
    const models = await readServedModels(client);
    if ("error" in models) {
      return fail(`could not list the models served at ${resolved.url}: ${models.error}`);
    }
    const served = servedModelIds(models.payload);
    if (!served.includes(resolved.model)) {
      return fail(
        `engine at ${resolved.url} is not serving '${resolved.model}' (serving: ${served.join(", ") || "nothing"})`,
      );
    }
  }

  // No launch has booted yet: the launch hooks only run inside the suite, so
  // this refusal needs no teardown.
  const reuse = existingRunRefusal(dbPath, runId, resolved.model);
  if (reuse !== null) return fail(reuse);

  const runInput = provenanceRunInput(resolved, launchContext.spec);
  const provenance = await buildProvenance(values, runInput, parsed.launch);
  const { slots, slotsReason } = await resolveSlotsForRun(resolved, parsed.launch);
  const launchPid = pidForRun(resolved, launchContext.launch);
  const { readers: hostReadersResult, reasons: readerReasons } = hostReaders(
    resolved.url,
    resolved.loopback,
    launchPid,
  );
  const { readers, reasons: finalReaderReasons } = withLaunchIoReason(
    hostReadersResult,
    readerReasons,
    launchContext.launch,
  );

  const db = new Database(dbPath);
  try {
    const runner = seams.runPerfSuite ?? runPerfSuite;
    await runner(
      db,
      buildOpts({
        ...runInput,
        runId,
        client,
        clock,
        provenance,
        readers,
        readerReasons: finalReaderReasons,
        slots,
        slotsReason,
        launchHooks: launchContext.launch?.hooks,
      }),
    );
    process.stdout.write(`run_id: ${runId}\n`);
    printPerfTable(listPerfRuns(db, { run_id: runId, model_name: resolved.model }));
    return launchExitStatus(launchContext.launch, resolved.url, runId);
  } finally {
    await launchContext.launch?.teardown();
    db.close();
  }
}
