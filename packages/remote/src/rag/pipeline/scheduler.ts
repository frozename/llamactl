/**
 * RAG pipeline scheduler. Wakes up every `tickIntervalMs` milliseconds,
 * enumerates pipelines whose manifest declares a `schedule:` field, and
 * fires `runPipeline` for any whose next-scheduled timestamp has
 * arrived. Patterned after the healer loop (`packages/agents/src/
 * healer/loop.ts`) — same `{ stop, done }` handle, same `--once`
 * test escape hatch, same injection points for `now()` + I/O seams.
 *
 * Concurrency: one wet run per pipeline at a time. If a pipeline is
 * still ingesting when its next tick arrives, we skip the fire and
 * journal a `schedule-skipped` entry. The scheduler itself is a
 * single-threaded loop — multiple pipelines that come due on the same
 * tick fire in sequence, not in parallel, so a runaway crawl can't
 * starve the scheduler.
 */

import { dirname } from "node:path";

import type { RunSummary } from "./runtime.js";
import type { RagPipelineManifest } from "./schema.js";
import type { PipelineRecord } from "./store.js";

import { appendFile, mkdir } from "../../safe-fs-promises.js";
import { runPipeline } from "./runtime.js";
import { journalPathFor, listPipelines, writeLastRun } from "./store.js";

/**
 * Compute the timestamp of the next scheduled run for a manifest
 * given its prior run. Returns `null` when the schedule is absent or
 * unparseable — callers treat null as "do not auto-run."
 *
 * Anchoring rules:
 *   - `@hourly` / `@daily` / `@weekly` are wall-clock anchored (top of
 *     the hour, midnight UTC, Sunday midnight UTC). Missing a window
 *     fires once at the next tick; we never backfill.
 *   - `@every N<unit>` is run-relative. First run (no prior) fires
 *     immediately; subsequent runs fire `N<unit>` after the last run.
 */
export function nextRunAt(
  schedule: string | undefined,
  lastRunAtMs: number | null,
  now: number,
): number | null {
  if (!schedule) return null;
  const trimmed = schedule.trim();
  if (trimmed === "@hourly") {
    return nextBoundary(now, 60 * 60 * 1000);
  }
  if (trimmed === "@daily") {
    return nextBoundary(now, 24 * 60 * 60 * 1000);
  }
  if (trimmed === "@weekly") {
    return nextWeeklyBoundary(now);
  }
  return nextEveryRunAt(trimmed, lastRunAtMs, now);
}

/** Sunday-at-midnight UTC cycle. Anchor to epoch Sunday
 *  (1970-01-04T00:00:00Z) so the math is stable. */
function nextWeeklyBoundary(now: number): number {
  const WEEK = 7 * 24 * 60 * 60 * 1000;
  const SUNDAY_EPOCH = Date.UTC(1970, 0, 4);
  const sinceAnchor = now - SUNDAY_EPOCH;
  const next = SUNDAY_EPOCH + Math.ceil(sinceAnchor / WEEK) * WEEK;
  return next > now ? next : next + WEEK;
}

/** `@every N<unit>` is run-relative: the first run (no prior) fires
 *  right away; subsequent runs fire `N<unit>` after the last run.
 *  Null when the expression doesn't parse. */
function nextEveryRunAt(trimmed: string, lastRunAtMs: number | null, now: number): number | null {
  const m = /^@every\s+(\d+)([mhd])$/.exec(trimmed);
  if (!m) return null;
  const step = everyStepMs(Number(m[1]), m[2]);
  if (step <= 0) return null;
  if (lastRunAtMs === null) return now;
  return lastRunAtMs + step;
}

function everyStepMs(n: number, unit: string | undefined): number {
  if (unit === "m") return n * 60_000;
  if (unit === "h") return n * 3_600_000;
  return n * 86_400_000;
}

function nextBoundary(now: number, periodMs: number): number {
  const next = Math.ceil(now / periodMs) * periodMs;
  return next > now ? next : next + periodMs;
}

export interface PipelineSchedulerOptions {
  /** Milliseconds between scheduler ticks. Clamped to >= 5000. */
  tickIntervalMs?: number;
  /** Run one tick and return. Default false. */
  once?: boolean;
  /** Emit a line to stderr on each tick? Default false. */
  verbose?: boolean;
  /** Injected clock — tests drive time forward deterministically. */
  now?: () => number;
  /**
   * Injection seams — tests replace these to avoid touching disk or
   * starting real ingestions. Defaults wire the real store + runtime.
   */
  listPipelines?: () => PipelineRecord[];
  runPipeline?: (manifest: RagPipelineManifest, journalPath: string) => Promise<RunSummary>;
  writeLastRun?: (name: string, summary: RunSummary) => void;
  journalPathFor?: (name: string) => string;
  /**
   * Called after every tick with the list of pipelines the scheduler
   * considered. Useful for CLI status lines + tests that want to
   * observe tick cadence without tailing the journal.
   */
  onTick?: (report: TickReport) => void;
  env?: NodeJS.ProcessEnv;
}

export interface PipelineSchedulerHandle {
  /** Ask the loop to stop after the current tick completes. */
  stop(): void;
  /** Resolves when the loop has stopped (or immediately for --once). */
  done: Promise<void>;
}

export interface TickReport {
  ts: string;
  /** Pipelines the scheduler saw this tick (excluding those with no schedule). */
  considered: number;
  /** Pipelines actually fired this tick. */
  fired: string[];
  /** Pipelines due-but-skipped because a previous run is still in flight. */
  skippedInFlight: string[];
  /** Parse errors for pipelines whose schedule string failed nextRunAt. */
  unparseable: string[];
}

/**
 * Journal entries the scheduler appends to each pipeline's own
 * `journal.jsonl`. Sharing the file with the runtime's entries keeps
 * a single linear audit trail per pipeline — `llamactl rag pipeline
 * logs <name>` surfaces both scheduler ticks and runtime events in
 * order.
 */
export type SchedulerJournalEntry =
  | {
      kind: "schedule-fired";
      ts: string;
      schedule: string;
      next_at: string;
    }
  | {
      kind: "schedule-skipped";
      ts: string;
      reason: "in-flight" | "schedule-unparseable";
      schedule: string;
    };

// SchedulerJournalEntry is additive to the runtime's JournalEntry —
// kept as a separate type alias since the runtime doesn't care about
// these entries, only the CLI's log tail does.

/** Resolved injection seams + shared state for one scheduler loop. */
interface SchedulerDeps {
  list: () => PipelineRecord[];
  write: (name: string, summary: RunSummary) => void;
  journalPath: (name: string) => string;
  run: (manifest: RagPipelineManifest, journalPath: string) => Promise<RunSummary>;
  inFlight: Set<string>;
  verbose: boolean;
}

function listRecordsSafe(deps: SchedulerDeps): PipelineRecord[] {
  try {
    return deps.list();
  } catch (err) {
    if (deps.verbose) {
      process.stderr.write(`rag-pipeline-scheduler: listPipelines failed: ${toMessage(err)}\n`);
    }
    return [];
  }
}

/** Classify + act on one scheduled pipeline for this tick:
 *  unparseable / not-due / in-flight / fire. */
async function processScheduledRecord(
  rec: PipelineRecord,
  schedule: string,
  nowMs: number,
  ts: string,
  deps: SchedulerDeps,
  report: TickReport,
): Promise<void> {
  const lastAt = rec.lastRun ? Date.parse(rec.lastRun.at) : null;
  const next = nextRunAt(schedule, Number.isFinite(lastAt) ? lastAt : null, nowMs);
  if (next === null) {
    report.unparseable.push(rec.name);
    await appendSchedulerEntry(deps.journalPath(rec.name), {
      kind: "schedule-skipped",
      ts,
      reason: "schedule-unparseable",
      schedule,
    });
    return;
  }
  if (next > nowMs) return;
  if (deps.inFlight.has(rec.name)) {
    report.skippedInFlight.push(rec.name);
    await appendSchedulerEntry(deps.journalPath(rec.name), {
      kind: "schedule-skipped",
      ts,
      reason: "in-flight",
      schedule,
    });
    return;
  }
  report.fired.push(rec.name);
  await fireScheduledRun(rec, schedule, nowMs, ts, deps);
}

/**
 * Fire and await — sequential within a tick keeps the scheduler
 * loop single-threaded and predictable. Long-running ingestions
 * don't block future ticks because we release `inFlight` in
 * `finally` and the outer loop only sleeps *between* ticks, not
 * during the run.
 */
async function fireScheduledRun(
  rec: PipelineRecord,
  schedule: string,
  nowMs: number,
  ts: string,
  deps: SchedulerDeps,
): Promise<void> {
  deps.inFlight.add(rec.name);
  const nextAfter = nextRunAt(schedule, nowMs, nowMs);
  // The scheduler only appends its own line, and its entries never feed
  // dedupe, so it must not load the journal: openJournal reads the whole
  // append-only file and builds the per-doc chunk-id index, and this runs
  // on every tick, so loading the journal held the whole journal in memory (#367).
  await appendSchedulerEntry(deps.journalPath(rec.name), {
    kind: "schedule-fired",
    ts,
    schedule,
    next_at: nextAfter !== null ? new Date(nextAfter).toISOString() : "unknown",
  });
  try {
    const summary = await deps.run(rec.manifest, deps.journalPath(rec.name));
    deps.write(rec.name, summary);
  } catch (err) {
    if (deps.verbose) {
      process.stderr.write(`rag-pipeline-scheduler: run ${rec.name} failed: ${toMessage(err)}\n`);
    }
    // Runtime already journals its own failures; the scheduler's
    // only obligation here is to release the inFlight slot.
  } finally {
    deps.inFlight.delete(rec.name);
  }
}

async function runSchedulerTick(
  nowMs: number,
  ts: string,
  deps: SchedulerDeps,
): Promise<TickReport> {
  const report: TickReport = {
    ts,
    considered: 0,
    fired: [],
    skippedInFlight: [],
    unparseable: [],
  };
  for (const rec of listRecordsSafe(deps)) {
    const schedule = rec.manifest.spec.schedule;
    if (!schedule) continue;
    report.considered++;
    await processScheduledRecord(rec, schedule, nowMs, ts, deps, report);
  }
  return report;
}

export function startPipelineScheduler(
  opts: PipelineSchedulerOptions = {},
): PipelineSchedulerHandle {
  const tickMs = Math.max(5_000, opts.tickIntervalMs ?? 60_000);
  const now = opts.now ?? Date.now;
  const deps: SchedulerDeps = {
    list: opts.listPipelines ?? ((): PipelineRecord[] => listPipelines(opts.env)),
    write:
      opts.writeLastRun ??
      ((name, summary): void => {
        writeLastRun(name, summary, opts.env);
      }),
    journalPath: opts.journalPathFor ?? ((name: string): string => journalPathFor(name, opts.env)),
    run:
      opts.runPipeline ??
      (async (manifest, path): Promise<RunSummary> =>
        await runPipeline({ manifest, journalPath: path })),
    inFlight: new Set<string>(),
    verbose: opts.verbose ?? false,
  };

  const state = { stopped: false };
  const isStopped = (): boolean => state.stopped;

  const done = (async (): Promise<void> => {
    for (;;) {
      const nowMs = now();
      const ts = new Date(nowMs).toISOString();
      const report = await runSchedulerTick(nowMs, ts, deps);
      if (deps.verbose) {
        process.stderr.write(
          `rag-pipeline-scheduler: tick ${ts} considered=${String(report.considered)} fired=${String(report.fired.length)} skipped=${String(report.skippedInFlight.length)}\n`,
        );
      }
      opts.onTick?.(report);

      if (opts.once || isStopped()) return;
      await sleep(tickMs);
      if (isStopped()) return;
    }
  })();

  return {
    stop(): void {
      state.stopped = true;
    },
    done,
  };
}

/**
 * Append-only journal write: the scheduler only appends its own line and
 * never reads the file back, so it must not go through openJournal — that
 * loads the whole journal and builds the per-doc chunk-id index, which ran
 * on every tick and held the entire journal in memory (#367). The JSON
 * shape on disk is unchanged (one JSON.stringify(entry) line ending in a
 * newline), so `rag pipeline logs` and existing readers still work.
 */
async function appendSchedulerEntry(path: string, entry: SchedulerJournalEntry): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // Journal failures are non-fatal — we continue the tick so one
    // broken pipeline doesn't freeze the scheduler.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
