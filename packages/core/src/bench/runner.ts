import { type ChildProcess, spawn } from "node:child_process";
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

export type BenchLease = { release?: () => void };
export type BenchLaunchGate = (rel: string, lease?: BenchLease) => string | null;

// Health probes and teardown can finish before the child. Occupancy ends on
// observed exit, even when the launch failed before reaching readiness.
export function spawnWithBenchLease<T extends ChildProcess>(lease: BenchLease, start: () => T): T {
  let child: T;
  try {
    child = start();
  } catch (err) {
    lease.release?.();
    throw err;
  }
  const release = lease.release;
  if (release) {
    const settle = (): void => {
      try {
        release();
      } catch (err) {
        console.warn("Could not release the exclusive benchmark group", err);
      }
    };
    if (child.pid === undefined) child.once("error", settle);
    else child.once("exit", settle);
  }
  return child;
}

async function runBenchProcess(
  rel: string,
  gate: BenchLaunchGate | undefined,
  run: () => Promise<SpawnResult>,
): Promise<SpawnResult | { error: string }> {
  const lease: BenchLease = {};
  try {
    const refusal = gate?.(rel, lease) ?? null;
    if (refusal !== null) return { error: refusal };
    return await run();
  } finally {
    lease.release?.();
  }
}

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
 * Timers and the liveness probe the lost-exit watchdog uses. Production uses
 * the real clock and `process.kill(pid, 0)`; tests inject fakes so the
 * lost-event path runs without depending on a runtime bug (#517).
 */
export interface LostExitWatchDeps {
  isAlive: (pid: number) => boolean;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  now: () => number;
}

export interface LostExitWatchOptions {
  /** How often to probe the child pid. */
  pollMs?: number;
  /** How long the pid may be gone with no exit event before giving up. */
  graceMs?: number;
  deps?: Partial<LostExitWatchDeps>;
}

const LOST_EXIT_POLL_MS = 1_000;
const LOST_EXIT_GRACE_MS = 2_000;

/** `process.kill(pid, 0)`: ESRCH means the pid is gone; EPERM means alive. */
export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const realWatchDeps: LostExitWatchDeps = {
  isAlive: pidIsAlive,
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms);
    // The watchdog must never keep the process alive on its own.
    handle.unref();
    return handle;
  },
  clearInterval: (handle) => {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
  now: () => Date.now(),
};

/**
 * #517: Bun's node:child_process on macOS can drop a child's stdout and its
 * 'exit' event entirely, even though the child exited and was reaped. Polls
 * the pid; once it has been gone for `graceMs` without the caller stopping
 * the watch, calls `onLost` exactly once. Returns a stop function that clears
 * the interval; it is safe to call more than once.
 */
export function watchForLostExit(
  pid: number,
  onLost: () => void,
  opts: LostExitWatchOptions = {},
): () => void {
  const deps: LostExitWatchDeps = { ...realWatchDeps, ...opts.deps };
  const graceMs = opts.graceMs ?? LOST_EXIT_GRACE_MS;
  let goneSince: number | null = null;
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    deps.clearInterval(handle);
  };
  const handle = deps.setInterval(() => {
    if (stopped) return;
    if (deps.isAlive(pid)) {
      goneSince = null;
      return;
    }
    const now = deps.now();
    goneSince ??= now;
    if (now - goneSince < graceMs) return;
    stop();
    onLost();
  }, opts.pollMs ?? LOST_EXIT_POLL_MS);
  return stop;
}

/** Exit code a run settles with when the child's exit event was lost. */
export const LOST_EXIT_CODE = 1;

export interface RunCliDeps {
  spawn: typeof spawn;
  lostExit: LostExitWatchOptions;
}

/**
 * Build a {@link RunCli}. `deps` is an internal/test seam; production uses
 * {@link defaultRunCli}.
 */
export function createRunCli(deps: Partial<RunCliDeps> = {}): RunCli {
  const spawnFn = deps.spawn ?? spawn;
  return (bin, args, onEvent, signal) =>
    new Promise((resolve, reject) => {
      const child = spawnFn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let stopWatch: (() => void) | null = null;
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
      // Every settle path goes through here: one settle, interval and abort
      // listener always released.
      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        stopWatch?.();
        stopWatch = null;
        signal?.removeEventListener("abort", onAbort);
        finish();
      };
      const exitWith = (code: number): void => {
        settle(() => {
          onEvent?.({ type: "exit", code });
          resolve({ code, stdout, stderr });
        });
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      child.once("spawn", () => {
        const pid = child.pid;
        if (settled || pid === undefined) return;
        stopWatch = watchForLostExit(
          pid,
          () => {
            const note = `llamactl: ${bin} (pid ${String(pid)}) is gone but its exit event was lost; treating the run as failed`;
            stderr += (stderr.length > 0 && !stderr.endsWith("\n") ? "\n" : "") + note + "\n";
            onEvent?.({ type: "stderr", line: note });
            exitWith(LOST_EXIT_CODE);
          },
          deps.lostExit,
        );
      });
      child.once("error", (err) => {
        settle(() => {
          reject(err);
        });
      });
      child.once("exit", (code) => {
        exitWith(code ?? 1);
      });
    });
}

export const defaultRunCli: RunCli = createRunCli();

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
   * Exclusive-group launch gate (#517), injected by callers because
   * core cannot read the residency store. Returns a refusal string when the
   * rel's declared-exclusive residency group is occupied, or null to launch.
   */
  launchRefusal?: BenchLaunchGate;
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
    const result = await runBenchProcess(rel, opts.launchRefusal, () =>
      run(bin, args, opts.onEvent, opts.signal),
    );
    if ("error" in result) return result;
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

// Part of #517: llama.cpp's common argument parser, which llama-mtmd-cli uses,
// applies these variables when -mu/-hf/-dr are missing from argv, and their
// value replaces or re-downloads the `-m` artifact the exclusive
// residency-group gate checked. LLAMA_ARG_MODEL is not listed because argv
// `-m` overrides it. Projector-source variables such as LLAMA_ARG_MMPROJ_URL
// are deliberately out of scope: they do not change the gated model rel.
// llama-bench (benchPreset) is not checked because it has its own parser and
// reads no LLAMA_ARG_* variables.
const MTMD_MODEL_SOURCE_ENV = [
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
] as const;

function mtmdModelSourceEnvRefusal(env: NodeJS.ProcessEnv, rel: string): string | null {
  for (const name of MTMD_MODEL_SOURCE_ENV) {
    const value = env[name];
    if (value !== undefined && value !== "") {
      return `${name} is set in the environment; llama-mtmd-cli would take its model from it instead of ${rel}, the rel the #517 exclusive residency-group gate checks`;
    }
  }
  return null;
}

function benchFailure(error: unknown): { error: string } {
  return { error: error instanceof Error ? error.message : String(error) };
}

export interface BenchVisionOptions {
  target: string;
  onEvent?: (e: BenchEvent) => void;
  launchRefusal?: BenchLaunchGate;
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

  const envRefusal = mtmdModelSourceEnvRefusal(process.env, rel);
  if (envRefusal) return { error: envRefusal };

  let image: string;
  try {
    image = resolveReferenceImage(resolved);
  } catch (err) {
    return benchFailure(err);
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
  const result = await runBenchProcess(rel, opts.launchRefusal, () =>
    run(bin, args, opts.onEvent, opts.signal),
  );
  if ("error" in result) return result;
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
