import { spawn } from "node:child_process";
import { dirname, join } from "node:path";

import type { BenchMode, ResolvedEnv } from "../types.js";

import { resolveBuildId } from "../build.js";
import { ctxForModel } from "../ctx.js";
import { resolveEnv } from "../env.js";
import { findLocalMmproj } from "../mmproj.js";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "../safe-fs.js";
import { resolveTarget } from "../target.js";
import { benchProfileArgs, serverProfileArgs } from "./launchArgs.js";
import { defaultModeForRel, machineLabel } from "./mode.js";
import { benchHistoryFile, benchProfileFile, benchVisionFile } from "./store.js";

const DEFAULT_PROFILES = ["default", "throughput", "conservative"] as const;
const DEFAULT_PROMPT = "Describe the image in one sentence.";
const REFERENCE_IMAGE_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgGAWDHAAAEAABSsRJZwAAAABJRU5ErkJggg==";

/** Lifecycle event emitted from bench runs. Mirrors `pull.PullEvent`. */
export type BenchEvent =
  | { type: "start"; command: string; args: string[] }
  | { type: "stdout"; line: string }
  | { type: "stderr"; line: string }
  | { type: "exit"; code: number }
  | { type: "profile-start"; profile: string }
  | { type: "profile-done"; profile: string; gen_ts: string; prompt_ts: string }
  | { type: "profile-fail"; profile: string; code: number };

export interface SpawnResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Injectable runner for `llama-bench` / `llama-mtmd-cli`. Tests swap in
 * a fake to assert argv assembly and exercise the parser without a
 * real llama.cpp binary on PATH. When a caller passes a `signal`, the
 * default runner SIGTERMs the child on abort.
 */
export type RunCli = (
  bin: string,
  args: string[],
  onEvent?: (e: BenchEvent) => void,
  signal?: AbortSignal,
) => Promise<SpawnResult>;

function drainLines(buf: string, onLine: (line: string) => void): string {
  let remaining = buf;
  let idx = nextLineBreak(remaining);
  while (idx !== -1) {
    const line = remaining.slice(0, idx);
    remaining = remaining.slice(idx + 1);
    if (line.length > 0) onLine(line);
    idx = nextLineBreak(remaining);
  }
  return remaining;
}

function nextLineBreak(value: string): number {
  const nl = value.indexOf("\n");
  const cr = value.indexOf("\r");
  if (nl === -1 && cr === -1) return -1;
  if (nl === -1) return cr;
  if (cr === -1) return nl;
  return Math.min(nl, cr);
}

/**
 * TEMPORARY (#517): child-lifecycle trace for an intermittent macOS CI hang in
 * the benchPresetRun R1 test. Inert unless LLAMACTL_DIAG_RUNCLI=1. Records are
 * shared with the test through a global symbol so its watchdog can `ps` them.
 */
export interface RunCliDiagRecord {
  pid: number | undefined;
  argv: string[];
  spawnedAtMs: number;
  events: string[];
  resolved: boolean;
}

const RUN_CLI_DIAG_KEY = Symbol.for("llamactl.diag.runCli");

function runCliDiagRecords(): RunCliDiagRecord[] | null {
  if (process.env["LLAMACTL_DIAG_RUNCLI"] !== "1") return null;
  const store = globalThis as unknown as Record<symbol, RunCliDiagRecord[] | undefined>;
  store[RUN_CLI_DIAG_KEY] ??= [];
  return store[RUN_CLI_DIAG_KEY];
}

function traceRunCliChild(
  records: RunCliDiagRecord[],
  child: ReturnType<typeof spawn>,
  argv: string[],
  spawnedAtMs: number,
): RunCliDiagRecord {
  const record: RunCliDiagRecord = {
    pid: child.pid,
    argv,
    spawnedAtMs,
    events: [],
    resolved: false,
  };
  records.push(record);
  const log = (what: string): void => {
    record.events.push(what);
    console.error(
      `[diag-r1] ${performance.now().toFixed(1)}ms runCli pid=${String(child.pid)} ${what}`,
    );
  };
  log(`spawned at=${spawnedAtMs.toFixed(1)}ms argv=${JSON.stringify(argv)}`);
  child.once("spawn", () => {
    log("spawn");
  });
  child.once("error", (err) => {
    log(`error ${String(err)}`);
  });
  child.once("exit", (code, sig) => {
    log(`exit code=${String(code)} signal=${String(sig)}`);
  });
  child.once("close", (code, sig) => {
    log(`close code=${String(code)} signal=${String(sig)}`);
  });
  child.stdout?.once("end", () => {
    log("stdout end");
  });
  child.stderr?.once("end", () => {
    log("stderr end");
  });
  return record;
}

export const defaultRunCli: RunCli = (bin, args, onEvent, signal) => {
  return new Promise((resolve, reject) => {
    const diagRecords = runCliDiagRecords();
    const spawnedAtMs = performance.now();
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const diag =
      diagRecords === null
        ? null
        : traceRunCliChild(diagRecords, child, [bin, ...args], spawnedAtMs);
    let stdout = "";
    let stderr = "";
    const attach = (
      stream: NodeJS.ReadableStream,
      kind: "stdout" | "stderr",
      bucket: (chunk: string) => void,
    ): void => {
      let buf = "";
      stream.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        bucket(text);
        buf += text;
        buf = drainLines(buf, (line) => onEvent?.({ type: kind, line }));
      });
      stream.on("end", () => {
        if (buf.length > 0) onEvent?.({ type: kind, line: buf });
      });
    };
    attach(child.stdout, "stdout", (t) => {
      stdout += t;
    });
    attach(child.stderr, "stderr", (t) => {
      stderr += t;
    });
    const onAbort = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // child may already be gone
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.once("exit", (code) => {
      signal?.removeEventListener("abort", onAbort);
      const c = code ?? 1;
      onEvent?.({ type: "exit", code: c });
      resolve({ code: c, stdout, stderr });
      if (diag !== null) {
        diag.resolved = true;
        console.error(
          `[diag-r1] ${performance.now().toFixed(1)}ms runCli pid=${String(child.pid)} resolved`,
        );
      }
    });
  });
};

// ---- context helpers ---------------------------------------------------

/**
 * Format a timestamp in the shape the shell uses:
 * `YYYY-MM-DDTHH:MM:SS±HHMM`, local time, no colon in the offset.
 */
export function formatBenchTimestamp(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const y = date.getFullYear();
  const mo = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const h = pad(date.getHours());
  const mi = pad(date.getMinutes());
  const s = pad(date.getSeconds());
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${String(y)}-${mo}-${d}T${h}:${mi}:${s}${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

// ---- JSONL / mtmd-cli parsers ----------------------------------------

/**
 * Parse a `llama-bench -o jsonl` transcript into `(gen_ts, prompt_ts)`.
 * Mirrors the shell's two-line jq idiom:
 *   gen_ts     = first row where n_gen > 0, avg_ts
 *   prompt_ts  = first row where n_prompt > 0 && n_gen == 0, avg_ts
 * Returns `'-1'` for missing metrics so the shell's comparator idiom
 * (`-gt` on printf %.0f) stays wire-compatible.
 */
interface BenchJsonlRow {
  n_gen?: number;
  n_prompt?: number;
  avg_ts?: number;
}

function parseBenchJsonlRow(line: string): BenchJsonlRow | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  try {
    return JSON.parse(trimmed) as BenchJsonlRow;
  } catch {
    return null;
  }
}

function benchStatString(value: number | null): string {
  return value === null ? "-1" : String(value);
}

export function parseBenchJsonlStats(output: string): {
  gen_ts: string;
  prompt_ts: string;
} {
  let gen: number | null = null;
  let prompt: number | null = null;
  for (const line of output.split("\n")) {
    const row = parseBenchJsonlRow(line);
    if (row?.avg_ts === undefined) continue;
    const nGen = row.n_gen ?? 0;
    const nPrompt = row.n_prompt ?? 0;
    const avg = row.avg_ts;
    if (gen === null && nGen > 0) gen = avg;
    if (prompt === null && nPrompt > 0 && nGen === 0) prompt = avg;
  }
  return {
    gen_ts: benchStatString(gen),
    prompt_ts: benchStatString(prompt),
  };
}

/**
 * Parse the stderr of `llama-mtmd-cli` for the four timing metrics the
 * vision bench records. Keeps the awk-style "first match wins" behaviour
 * of the shell helper so re-runs inside a single stderr don't clobber
 * earlier values.
 */
const MTMD_MS_PATTERN = /([0-9]+(?:\.[0-9]+)?)\s+ms/;
const MTMD_TPS_PATTERN = /([0-9]+(?:\.[0-9]+)?)\s+tokens per second/;

interface MtmdScanState {
  load: string | null;
  encode: string | null;
  prompt: string | null;
  gen: string | null;
}

function extractMetric(raw: string, pattern: RegExp): string | null {
  const m = pattern.exec(raw);
  return m?.[1] ?? null;
}

/** Fill each still-null metric from one stderr line; first match wins. */
function scanMtmdLine(stats: MtmdScanState, raw: string): void {
  if (stats.load === null && raw.includes("load time =")) {
    stats.load = extractMetric(raw, MTMD_MS_PATTERN);
  }
  if (stats.encode === null && raw.includes("image slice encoded in")) {
    stats.encode = extractMetric(raw, MTMD_MS_PATTERN);
  }
  if (stats.prompt === null && raw.includes("prompt eval time =")) {
    stats.prompt = extractMetric(raw, MTMD_TPS_PATTERN);
  }
  if (stats.gen === null && !raw.includes("prompt") && raw.includes("eval time =")) {
    stats.gen = extractMetric(raw, MTMD_TPS_PATTERN);
  }
}

export function parseMtmdCliStats(stderr: string): {
  load_ms: string;
  image_encode_ms: string;
  prompt_tps: string;
  gen_tps: string;
} {
  const stats: MtmdScanState = { load: null, encode: null, prompt: null, gen: null };
  for (const raw of stderr.split("\n")) {
    scanMtmdLine(stats, raw);
  }
  return {
    load_ms: stats.load ?? "0",
    image_encode_ms: stats.encode ?? "0",
    prompt_tps: stats.prompt ?? "",
    gen_tps: stats.gen ?? "",
  };
}

// ---- writers -----------------------------------------------------------

function atomicRewrite(file: string, body: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${String(process.pid)}-${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, body);
  renameSync(tmp, file);
}

interface BenchProfileWrite {
  machine: string;
  rel: string;
  mode: BenchMode;
  ctx: string;
  build: string;
  profile: string;
  gen_ts: string;
  prompt_ts: string;
}

/**
 * Upsert a tuned bench-profile row (keyed by machine+rel+mode+ctx+build),
 * rewriting the file atomically. Also appends a matching bench-history
 * row so the history file remains a strict log of every benchmark run.
 */
export function writeBenchProfile(
  row: BenchProfileWrite,
  resolved: ResolvedEnv = resolveEnv(),
): void {
  const profileFile = benchProfileFile(resolved);
  const updated = formatBenchTimestamp();
  const kept: string[] = [];
  if (existsSync(profileFile)) {
    const raw = readFileSync(profileFile, "utf8");
    for (const line of raw.split("\n")) {
      if (line === "") continue;
      const cols = line.split("\t");
      const drop =
        cols.length >= 9 &&
        cols[0] === row.machine &&
        cols[1] === row.rel &&
        cols[2] === row.mode &&
        cols[3] === row.ctx &&
        cols[4] === row.build;
      if (!drop) kept.push(line);
    }
  }
  kept.push(
    [
      row.machine,
      row.rel,
      row.mode,
      row.ctx,
      row.build,
      row.profile,
      row.gen_ts,
      row.prompt_ts,
      updated,
    ].join("\t"),
  );
  atomicRewrite(profileFile, `${kept.join("\n")}\n`);

  const historyFile = benchHistoryFile(resolved);
  mkdirSync(dirname(historyFile), { recursive: true });
  const historyLine = [
    updated,
    row.machine,
    row.rel,
    row.mode,
    row.ctx,
    row.build,
    row.profile,
    row.gen_ts,
    row.prompt_ts,
    serverProfileArgs(row.profile),
  ].join("\t");
  appendFileSync(historyFile, `${historyLine}\n`);
}

interface BenchVisionWrite {
  machine: string;
  rel: string;
  ctx: string;
  build: string;
  load_ms: string;
  image_encode_ms: string;
  prompt_tps: string;
  gen_tps: string;
}

/**
 * Upsert a vision bench row keyed by machine+rel+build. Unlike the text
 * tuning file, vision records don't carry a `mode` column — the file's
 * existence is the signal that the row represents a real vision-path
 * bench rather than a text throughput bucket.
 */
export function writeBenchVision(
  row: BenchVisionWrite,
  resolved: ResolvedEnv = resolveEnv(),
): void {
  const file = benchVisionFile(resolved);
  const updated = formatBenchTimestamp();
  const kept: string[] = [];
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    for (const line of raw.split("\n")) {
      if (line === "") continue;
      const cols = line.split("\t");
      const drop =
        cols.length >= 9 && cols[0] === row.machine && cols[1] === row.rel && cols[3] === row.build;
      if (!drop) kept.push(line);
    }
  }
  kept.push(
    [
      row.machine,
      row.rel,
      row.ctx,
      row.build,
      row.load_ms,
      row.image_encode_ms,
      row.prompt_tps,
      row.gen_tps,
      updated,
    ].join("\t"),
  );
  atomicRewrite(file, `${kept.join("\n")}\n`);
}

// ---- reference image -------------------------------------------------

/**
 * Produce a path to a reference image usable by llama-mtmd-cli. When
 * LOCAL_AI_BENCH_IMAGE points at an existing file we trust the user's
 * choice; otherwise we materialise a 1×1 PNG next to the runtime dir
 * so the bench has something valid to encode.
 */
export function resolveReferenceImage(resolved: ResolvedEnv = resolveEnv()): string {
  const override = resolved.LOCAL_AI_BENCH_IMAGE;
  if (override && override.length > 0) {
    if (!existsSync(override)) {
      throw new Error(`LOCAL_AI_BENCH_IMAGE=${override}: file not found`);
    }
    return override;
  }
  const imagePath = join(resolved.LOCAL_AI_RUNTIME_DIR, "bench-assets", "reference-1x1.png");
  if (!existsSync(imagePath)) {
    mkdirSync(dirname(imagePath), { recursive: true });
    writeFileSync(imagePath, Buffer.from(REFERENCE_IMAGE_BASE64, "base64"));
  }
  return imagePath;
}

// ---- orchestration: bench preset --------------------------------------

export interface BenchPresetOptions {
  target: string;
  mode?: "auto" | BenchMode;
  onEvent?: (e: BenchEvent) => void;
  runCli?: RunCli;
  resolved?: ResolvedEnv;
  signal?: AbortSignal;
  /**
   * Read-only exclusive-group launch gate (#517), injected by callers because
   * core cannot read the residency store. Returns a refusal string when the
   * rel's declared-exclusive residency group is occupied, or null to launch.
   */
  launchRefusal?: (rel: string) => string | null;
}

export interface BenchPresetAttempt {
  profile: string;
  gen_ts: string;
  prompt_ts: string;
  code: number;
  success: boolean;
}

export interface BenchPresetResult {
  rel: string;
  machine: string;
  mode: BenchMode;
  ctx: string;
  build: string;
  bestProfile: string;
  gen_ts: string;
  prompt_ts: string;
  attempts: BenchPresetAttempt[];
}

function compareNumericStrings(a: string, b: string): number {
  const x = Math.round(Number.parseFloat(a));
  const y = Math.round(Number.parseFloat(b));
  if (!Number.isFinite(x) && !Number.isFinite(y)) return 0;
  if (!Number.isFinite(x)) return -1;
  if (!Number.isFinite(y)) return 1;
  return x - y;
}

/** Pick the faster attempt by gen_ts, tie-breaking on prompt_ts. */
function betterAttempt(
  best: BenchPresetAttempt | null,
  attempt: BenchPresetAttempt,
): BenchPresetAttempt {
  if (!best) return attempt;
  const genCmp = compareNumericStrings(attempt.gen_ts, best.gen_ts);
  if (genCmp > 0) return attempt;
  if (genCmp === 0 && compareNumericStrings(attempt.prompt_ts, best.prompt_ts) > 0) {
    return attempt;
  }
  return best;
}

/**
 * Run `llama-bench` across the three canonical profiles (default,
 * throughput, conservative) for a given rel, pick the fastest by
 * gen_ts (tie-breaking on prompt_ts), and upsert the tuned record.
 * Returns a structured summary with the per-profile attempts so CLI
 * consumers can print a table and Electron can render it.
 */
export async function benchPreset(
  opts: BenchPresetOptions,
): Promise<BenchPresetResult | { error: string }> {
  const resolved = opts.resolved ?? resolveEnv();
  const rel = resolveTarget(opts.target);
  if (!rel) return { error: `Unknown bench target: ${opts.target}` };

  const modelPath = join(resolved.LLAMA_CPP_MODELS, rel);
  if (!existsSync(modelPath)) {
    return { error: `Model file not found: ${modelPath}` };
  }

  const bin = join(resolved.LLAMA_CPP_BIN, "llama-bench");
  if (!existsSync(bin)) {
    return { error: `llama-bench binary not found: ${bin}` };
  }

  const modeArg = opts.mode ?? "auto";
  const mode: BenchMode = modeArg === "auto" ? defaultModeForRel(rel, resolved) : modeArg;

  const ctx = ctxForModel(rel, resolved);
  const build = resolveBuildId(resolved);
  const machine = machineLabel(resolved);
  const run = opts.runCli ?? defaultRunCli;

  const attempts: BenchPresetAttempt[] = [];
  let best: BenchPresetAttempt | null = null;

  for (const profile of DEFAULT_PROFILES) {
    opts.onEvent?.({ type: "profile-start", profile });
    const extra = benchProfileArgs(profile).split(/\s+/).filter(Boolean);
    const args = [
      "-m",
      modelPath,
      "-pg",
      "256,64",
      "-r",
      "1",
      "-ngl",
      "999",
      ...extra,
      "-o",
      "jsonl",
    ];
    opts.onEvent?.({ type: "start", command: bin, args });
    if (opts.signal?.aborted) {
      return { error: "Bench preset aborted" };
    }
    // #517: each profile is a separate llama-bench process that loads the full
    // model and a sandbox bench writes no residency_states row, so a group peer
    // admitted during an earlier profile must refuse the later ones. A refused
    // sweep writes no tuned record.
    const refusal = opts.launchRefusal?.(rel) ?? null;
    if (refusal !== null) return { error: refusal };
    const result = await run(bin, args, opts.onEvent, opts.signal);
    if (result.code !== 0) {
      attempts.push({ profile, gen_ts: "-1", prompt_ts: "-1", code: result.code, success: false });
      opts.onEvent?.({ type: "profile-fail", profile, code: result.code });
      continue;
    }
    const { gen_ts, prompt_ts } = parseBenchJsonlStats(result.stdout);
    const attempt: BenchPresetAttempt = {
      profile,
      gen_ts,
      prompt_ts,
      code: 0,
      success: true,
    };
    attempts.push(attempt);
    opts.onEvent?.({ type: "profile-done", profile, gen_ts, prompt_ts });

    best = betterAttempt(best, attempt);
  }

  if (!best) return { error: `No successful benchmark profiles for ${rel}` };

  writeBenchProfile(
    {
      machine,
      rel,
      mode,
      ctx,
      build,
      profile: best.profile,
      gen_ts: best.gen_ts,
      prompt_ts: best.prompt_ts,
    },
    resolved,
  );

  return {
    rel,
    machine,
    mode,
    ctx,
    build,
    bestProfile: best.profile,
    gen_ts: best.gen_ts,
    prompt_ts: best.prompt_ts,
    attempts,
  };
}

// ---- orchestration: bench vision --------------------------------------

export interface BenchVisionOptions {
  target: string;
  onEvent?: (e: BenchEvent) => void;
  runCli?: RunCli;
  resolved?: ResolvedEnv;
  signal?: AbortSignal;
}

export interface BenchVisionResult {
  rel: string;
  machine: string;
  ctx: string;
  build: string;
  mmproj: string;
  image: string;
  load_ms: string;
  image_encode_ms: string;
  prompt_tps: string;
  gen_tps: string;
}

/**
 * Run the real multimodal bench via `llama-mtmd-cli`. Mirrors the
 * shell `llama-bench-vision`: find mmproj + reference image, run one
 * describe-the-image pass, parse timings from stderr, write record.
 * Returns an error shape rather than throwing so the CLI wrapper can
 * translate it into a clean rc=1 message.
 */
export async function benchVision(
  opts: BenchVisionOptions,
): Promise<BenchVisionResult | { error: string }> {
  const resolved = opts.resolved ?? resolveEnv();
  const rel = resolveTarget(opts.target);
  if (!rel) return { error: `Unknown bench target: ${opts.target}` };

  const bin = join(resolved.LLAMA_CPP_BIN, "llama-mtmd-cli");
  if (!existsSync(bin)) {
    return { error: `llama-mtmd-cli binary not found: ${bin}` };
  }

  const modelPath = join(resolved.LLAMA_CPP_MODELS, rel);
  if (!existsSync(modelPath)) {
    return { error: `Model file not found: ${modelPath}` };
  }

  const sep = rel.lastIndexOf("/");
  if (sep < 0) return { error: `Invalid rel: ${rel}` };
  const modelDir = join(resolved.LLAMA_CPP_MODELS, rel.slice(0, sep));
  const mmproj = findLocalMmproj(modelDir);
  if (!mmproj) {
    return {
      error: `No mmproj sibling found for ${rel}; vision bench requires a multimodal projector`,
    };
  }

  let image: string;
  try {
    image = resolveReferenceImage(resolved);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }

  const ctx = ctxForModel(rel, resolved);
  const build = resolveBuildId(resolved);
  const machine = machineLabel(resolved);
  const run = opts.runCli ?? defaultRunCli;

  const args = [
    "-m",
    modelPath,
    "--mmproj",
    mmproj,
    "--image",
    image,
    "-p",
    DEFAULT_PROMPT,
    "-n",
    "32",
    "-ngl",
    "999",
    "--no-warmup",
  ];
  opts.onEvent?.({ type: "start", command: bin, args });
  if (opts.signal?.aborted) {
    return { error: "Bench vision aborted" };
  }
  const result = await run(bin, args, opts.onEvent, opts.signal);
  if (result.code !== 0) {
    const tail = result.stderr.split("\n").slice(-20).join("\n");
    return { error: `llama-mtmd-cli failed (code=${String(result.code)})\n${tail}` };
  }

  const parsed = parseMtmdCliStats(result.stderr);
  if (!parsed.prompt_tps || !parsed.gen_tps) {
    return {
      error: `Failed to parse timing from llama-mtmd-cli output`,
    };
  }

  writeBenchVision(
    {
      machine,
      rel,
      ctx,
      build,
      load_ms: parsed.load_ms,
      image_encode_ms: parsed.image_encode_ms,
      prompt_tps: parsed.prompt_tps,
      gen_tps: parsed.gen_tps,
    },
    resolved,
  );

  return {
    rel,
    machine,
    ctx,
    build,
    mmproj,
    image,
    load_ms: parsed.load_ms,
    image_encode_ms: parsed.image_encode_ms,
    prompt_tps: parsed.prompt_tps,
    gen_tps: parsed.gen_tps,
  };
}
