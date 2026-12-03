import { join } from "node:path";

import type { ResolvedEnv } from "./types.js";
import type { WorkloadKey } from "./workloadRuntime.js";

import { resolveEnv } from "./env.js";
import { stat } from "./safe-fs-promises.js";
import { closeSync, createReadStream, existsSync, openSync, readSync } from "./safe-fs.js";
import { workloadRuntimeDir } from "./workloadRuntime.js";

/** Absolute path to the llama-server stdout/stderr capture file. */
export function serverLogFile(resolved: ResolvedEnv = resolveEnv(), key: WorkloadKey): string {
  return join(workloadRuntimeDir(resolved, key), "llama-server.log");
}

/**
 * Bounds agent heap during log tails: backfill replays at most the final 1 MiB
 * of the log file instead of the whole file (#367).
 */
export const SERVER_LOG_BACKFILL_WINDOW_BYTES = 1024 * 1024;

/**
 * Bounds agent heap during log tails: a line longer than 1 MiB is dropped
 * rather than buffered forever by the follow loop (#367).
 */
export const SERVER_LOG_MAX_LINE_CHARS = 1024 * 1024;

export type LogLineEvent = { type: "line"; line: string };

export interface TailOptions {
  key: WorkloadKey;
  /** How many existing lines from the tail of the file to emit first.
   *  Default 50. Pass 0 to start in follow mode without any backfill. */
  lines?: number;
  /** When true, keep polling for appends after the backfill drains.
   *  The function returns only when opts.signal aborts. Default false. */
  follow?: boolean;
  resolved?: ResolvedEnv;
  signal?: AbortSignal;
  onLine: (e: LogLineEvent) => void;
  /** Polling interval in ms for follow mode. Default 200. */
  intervalMs?: number;
}

/** Poll until the log file exists. Returns false when aborted first. */
async function waitForLogFile(
  file: string,
  interval: number,
  signal?: AbortSignal,
): Promise<boolean> {
  while (!existsSync(file)) {
    if (signal?.aborted) return false;
    await sleep(interval);
  }
  return true;
}

/** Reads the final bytes of the file, plus the one byte just before the window. */
function readBackfillWindow(file: string, size: number): { start: number; bytes: Buffer } {
  const start = Math.max(0, size - SERVER_LOG_BACKFILL_WINDOW_BYTES);
  // The extra byte before the window means a line that starts exactly at
  // `start` is still preceded by its own newline and survives the partial-line
  // drop below, so at most WINDOW + 1 bytes are ever held.
  const readStart = Math.max(0, start - 1);
  const length = Math.max(0, size - readStart);
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    const bytesRead = readSync(fd, buffer, 0, length, readStart);
    return { start, bytes: buffer.subarray(0, bytesRead) };
  } finally {
    closeSync(fd);
  }
}

/** Emit the last `maxBackfill` lines found in the bounded backfill window. */
function emitBackfillLines(
  file: string,
  maxBackfill: number,
  size: number,
  opts: TailOptions,
): "done" | "aborted" {
  // Lines that start before the final 1 MiB are not replayed; a tail of a
  // multi-gigabyte log costs 1 MiB of heap rather than the whole file (#367).
  const { start, bytes } = readBackfillWindow(file, size);
  let window = bytes;
  if (start > 0) {
    const newline = bytes.indexOf(0x0a);
    // Without a newline every byte belongs to a line that began before the
    // window, so there is nothing complete to emit.
    if (newline === -1) return "done";
    window = bytes.subarray(newline + 1);
  }
  // 0x0A never occurs inside a UTF-8 multi-byte sequence, so a byte-offset cut
  // cannot split a character that we go on to emit.
  const lines = new TextDecoder().decode(window).split("\n");
  // A file ending in '\n' leaves a trailing empty entry we don't want to
  // surface as a blank line.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  for (const line of lines.slice(-maxBackfill)) {
    if (opts.signal?.aborted) return "aborted";
    opts.onLine({ type: "line", line });
  }
  return "done";
}

/**
 * Splits streamed log text into complete lines while holding at most
 * `maxLineChars` of an unterminated line. Each pushed chunk is scanned once,
 * so the cost of a poll is linear in the bytes appended (#367).
 */
export class ServerLogLineSplitter {
  #tail = "";
  #discarding = false;

  constructor(private readonly maxLineChars: number = SERVER_LOG_MAX_LINE_CHARS) {}

  /** Characters of the unterminated line currently held. */
  get bufferedChars(): number {
    return this.#tail.length;
  }

  /** True while skipping an over-long line up to its next newline. */
  get discarding(): boolean {
    return this.#discarding;
  }

  /** Forget any partial or discarded line, e.g. after a truncate or rotate. */
  reset(): void {
    this.#tail = "";
    this.#discarding = false;
  }

  /** Feed the next chunk and return the lines it completed, dropping any over the cap. */
  push(chunk: string): string[] {
    const lines: string[] = [];
    let from = 0;
    let newline = chunk.indexOf("\n");
    while (newline !== -1) {
      if (this.#discarding) {
        // This newline ends the over-long line we were skipping.
        this.#discarding = false;
      } else if (this.#tail.length + (newline - from) <= this.maxLineChars) {
        lines.push(this.#tail + chunk.slice(from, newline));
      }
      this.#tail = "";
      from = newline + 1;
      newline = chunk.indexOf("\n", from);
    }
    if (!this.#discarding && from < chunk.length) {
      if (this.#tail.length + (chunk.length - from) > this.maxLineChars) {
        // An unterminated line outgrew the cap; drop what we held and skip
        // ahead to its newline instead of growing the buffer further (#367).
        this.#tail = "";
        this.#discarding = true;
      } else {
        this.#tail += chunk.slice(from);
      }
    }
    return lines;
  }
}

interface FollowState {
  position: number;
  splitter: ServerLogLineSplitter;
}

/** Stream bytes appended since `state.position`, emitting each completed line. */
async function emitAppendedLines(
  file: string,
  size: number,
  state: FollowState,
  opts: TailOptions,
): Promise<"continue" | "aborted"> {
  const stream = createReadStream(file, {
    start: state.position,
    end: size - 1,
    encoding: "utf8",
  });
  for await (const chunk of stream) {
    if (opts.signal?.aborted) return "aborted";
    for (const line of state.splitter.push(String(chunk))) {
      opts.onLine({ type: "line", line });
    }
  }
  state.position = size;
  return "continue";
}

/** Poll the file for appends, emitting new lines until the signal aborts. */
async function followLogAppends(
  file: string,
  startPosition: number,
  interval: number,
  opts: TailOptions,
): Promise<void> {
  const state: FollowState = { position: startPosition, splitter: new ServerLogLineSplitter() };
  while (!opts.signal?.aborted) {
    let current: Awaited<ReturnType<typeof stat>>;
    try {
      current = await stat(file);
    } catch {
      // File disappeared (rotated or removed); wait and retry.
      await sleep(interval);
      continue;
    }
    if (current.size < state.position) {
      // Log was truncated or rotated; reset.
      state.position = 0;
      state.splitter.reset();
    }
    if (current.size > state.position) {
      const status = await emitAppendedLines(file, current.size, state, opts);
      if (status === "aborted") return;
    }
    await sleep(interval);
  }
}

/**
 * Emits the last N lines of the server log to `onLine`, then (when
 * `follow` is set) keeps polling the file for appends and yields each
 * new full line. Terminates cleanly when the abort signal fires.
 *
 * Uses polling + size comparison rather than fs.watch because the
 * latter's semantics diverge across platforms (notably on macOS the
 * fsevents backend buffers writes) and the tail-f UX tolerates a
 * 200 ms lag fine.
 */
export async function tailServerLog(opts: TailOptions): Promise<void> {
  const resolved = opts.resolved ?? resolveEnv();
  const file = serverLogFile(resolved, opts.key);
  const follow = opts.follow ?? false;
  const maxBackfill = opts.lines ?? 50;
  const interval = opts.intervalMs ?? 200;

  if (!existsSync(file)) {
    if (!follow) return;
    const appeared = await waitForLogFile(file, interval, opts.signal);
    if (!appeared) return;
  }

  // Backfill.
  const initial = await stat(file);
  if (maxBackfill > 0) {
    const backfill = emitBackfillLines(file, maxBackfill, initial.size, opts);
    if (backfill === "aborted") return;
  }

  if (!follow) return;

  await followLogAppends(file, initial.size, interval, opts);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
