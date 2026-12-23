import { scheduleDeadline, systemClock } from "@cell/executor";
import { isAbsolute } from "node:path";

import { MetricsTail } from "./metrics.js";

export interface CommandRequest {
  readonly argv: readonly string[];
  readonly stdin?: Uint8Array;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly outputMaxBytes?: number;
  readonly streamsClosedMarker?: string;
  readonly metricsMarker?: string;
  readonly signal?: AbortSignal;
  readonly afterExit?: () => Promise<void>;
  readonly onHostDrainBound?: () => Promise<void>;
  readonly onBackendDeadline?: () => Promise<void>;
  readonly onExit?: () => void;
}

export type StreamCommandRequest = Omit<CommandRequest, "stdin"> & {
  readonly stdin?: CommandRequest["stdin"] | ReadableStream<Uint8Array>;
};

export interface CommandResult {
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly timedOut: boolean;
  readonly outputLimitReached: boolean;
  /**
   * Diagnostic only: output from descendants after the relay grace may be dropped. The wrapper
   * marker can be forged by sandboxed code, so this flag must not drive protocol decisions.
   */
  readonly streamsClosedByBound: boolean;
  /** Diagnostic cgroup CPU seconds measured across the invocation; zero when unavailable. */
  readonly cpuS: number;
  /**
   * Diagnostic cgroup memory peak since the invocation reset, or a lease-scoped upper bound
   * when the kernel does not support resetting memory.peak; zero when unavailable.
   */
  readonly peakRssKiB: number;
}

export interface StreamingCommandResult {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<{
    readonly rc: number;
    /** Diagnostic cgroup CPU seconds measured across the invocation; zero when unavailable. */
    readonly cpuS: number;
    /**
     * Diagnostic cgroup memory peak since the invocation reset, or a lease-scoped upper bound
     * when the kernel does not support resetting memory.peak; zero when unavailable.
     */
    readonly peakRssKiB: number;
    readonly timedOut: boolean;
    readonly outputLimitReached: boolean;
    readonly streamsClosedByBound: boolean;
  }>;
}

type ProcessRead = { readonly done: true } | { readonly done: false; readonly value: Uint8Array };

interface ProcessReader {
  read(): Promise<ProcessRead>;
  cancel(): Promise<void>;
}

interface StreamProgress {
  readonly ended: readonly [Promise<void>, Promise<void>];
  finish(index: 0 | 1): void;
}

function createStreamProgress(): StreamProgress {
  let finishFirst: () => void = () => undefined;
  let finishSecond: () => void = () => undefined;
  return {
    ended: [
      new Promise<void>((resolve) => {
        finishFirst = resolve;
      }),
      new Promise<void>((resolve) => {
        finishSecond = resolve;
      }),
    ],
    finish(index: 0 | 1): void {
      if (index === 0) finishFirst();
      else finishSecond();
    },
  };
}

function processReader(stream: ReadableStream<Uint8Array>): ProcessReader {
  const reader = stream.getReader();
  return {
    read: async (): Promise<ProcessRead> => {
      const result = await reader.read();
      if (result.done) return { done: true };
      if (!(result.value instanceof Uint8Array)) throw new Error("Podman output is not bytes");
      return { done: false, value: result.value };
    },
    cancel: async (): Promise<void> => {
      await reader.cancel();
    },
  };
}

export function podmanFailure(operation: string, result: CommandResult): Error {
  const stderr = new TextDecoder().decode(result.stderr).slice(0, 4096).trim();
  if (result.timedOut)
    return new Error(`${operation} timed out${stderr.length === 0 ? "" : `: ${stderr}`}`);
  return new Error(
    stderr.length === 0
      ? `${operation} failed with exit code ${String(result.code)}`
      : `${operation} failed with exit code ${String(result.code)}: ${stderr}`,
  );
}

const DEFAULT_OUTPUT_MAX = 1_048_576;

function joinBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function isClosedInput(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EPIPE";
}

function bunProcess(request: StreamCommandRequest): {
  readonly stdin?: { write(bytes: Uint8Array): Promise<number>; end(): Promise<void> };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
} {
  const child = Bun.spawn({
    cmd: [...request.argv],
    env: { ...request.env },
    stdin: request.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  const input = child.stdin;
  return {
    ...(input === undefined
      ? {}
      : {
          stdin: {
            write: async (value: Uint8Array): Promise<number> => await input.write(value),
            end: async (): Promise<void> => {
              await input.end();
            },
          },
        }),
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited,
    kill: (): void => {
      child.kill();
    },
  };
}

function launchRequest(request: StreamCommandRequest): ReturnType<typeof bunProcess> {
  for (const marker of [request.metricsMarker, request.streamsClosedMarker]) {
    if (marker !== undefined && !/^[A-Za-z0-9_:-]{1,128}$/.test(marker))
      throw new Error("invalid output marker");
  }
  if (request.argv.length === 0 || !isAbsolute(request.argv[0] ?? ""))
    throw new Error("Podman path must be absolute");
  return bunProcess(request);
}

const HOST_DRAIN_BOUND_MS = 250;
const CLEANUP_BUDGET_MS = 3_000;

type ProcessInput = NonNullable<ReturnType<typeof bunProcess>["stdin"]>;

async function writeBytes(input: ProcessInput, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) offset += await input.write(bytes.subarray(offset));
}

function streamInput(
  child: ReturnType<typeof bunProcess>,
  stdin: StreamCommandRequest["stdin"],
): { done: Promise<void>; stop(): void } {
  const reader = stdin instanceof ReadableStream ? stdin.getReader() : undefined;
  const done = writeInput();
  void done.catch(() => undefined);
  return {
    done,
    stop: (): void => {
      if (reader !== undefined) void reader.cancel().catch(() => undefined);
    },
  };

  async function writeInput(): Promise<void> {
    if (stdin === undefined) return;
    if (child.stdin === undefined) throw new Error("Podman stdin pipe unavailable");
    try {
      if (reader === undefined && stdin instanceof Uint8Array) await writeBytes(child.stdin, stdin);
      if (reader !== undefined) {
        for (let item = await reader.read(); !item.done; item = await reader.read())
          await writeBytes(child.stdin, item.value);
      }
      await child.stdin.end();
    } catch (error) {
      if (!isClosedInput(error)) throw error;
    } finally {
      reader?.releaseLock();
    }
  }
}

async function finishStream(
  child: ReturnType<typeof bunProcess>,
  request: StreamCommandRequest,
  readers: ProcessReader[],
  streamProgress: StreamProgress,
  input: ReturnType<typeof streamInput>,
  getDrainTask: () => Promise<void> | undefined,
  drain: () => Promise<void>,
  closeOutputs: () => void,
  flushTail: () => void,
  budget: { count: number; reached: boolean; closed: boolean },
  metrics: { cpuS: number; peakRssKiB: number; closed: boolean },
): Promise<{
  readonly rc: number;
  readonly cpuS: number;
  readonly peakRssKiB: number;
  readonly timedOut: boolean;
  readonly outputLimitReached: boolean;
  readonly streamsClosedByBound: boolean;
}> {
  let stopTimeout: (() => void) | undefined;
  const childExit = child.exited.then((rc) => ({ rc, timedOut: false }));
  const timeout = new Promise<{ rc: number; timedOut: boolean }>((resolve) => {
    if (request.timeoutMs === undefined) return;
    stopTimeout = scheduleDeadline(systemClock, systemClock.now(), request.timeoutMs, () => {
      child.kill();
      resolve({ rc: 124, timedOut: true });
    });
  });
  try {
    const outcome = await (request.timeoutMs === undefined
      ? childExit
      : Promise.race([childExit, timeout]));
    stopTimeout?.();
    input.stop();
    await cleanStreamProcess(request, outcome.timedOut);
    await input.done;
    const activeDrain = getDrainTask() ?? drain();
    let drained = await waitWithin(Promise.all(streamProgress.ended), HOST_DRAIN_BOUND_MS);
    const streamsClosedByBound = !drained;
    if (!drained) {
      if (!outcome.timedOut) await cleanStreamDrain(request);
      flushTail();
      closeOutputs();
      drained = await waitWithin(activeDrain, HOST_DRAIN_BOUND_MS);
    }
    if (!drained) {
      child.kill();
      for (const reader of readers) void reader.cancel().catch(() => undefined);
    }
    return {
      rc: outcome.rc,
      cpuS: metrics.cpuS,
      peakRssKiB: metrics.peakRssKiB,
      timedOut: outcome.timedOut,
      outputLimitReached: budget.reached,
      streamsClosedByBound: streamsClosedByBound || metrics.closed,
    };
  } finally {
    stopTimeout?.();
    input.stop();
  }
}

async function cleanStreamProcess(request: StreamCommandRequest, timedOut: boolean): Promise<void> {
  const cleanup = timedOut ? request.onBackendDeadline : request.afterExit;
  if (cleanup !== undefined) await requireCleanupWithin(cleanup, Date.now() + CLEANUP_BUDGET_MS);
}

async function cleanStreamDrain(request: StreamCommandRequest): Promise<void> {
  if (request.onHostDrainBound !== undefined)
    await requireCleanupWithin(request.onHostDrainBound, Date.now() + CLEANUP_BUDGET_MS);
}

function enqueueCapped(
  controller: ReadableStreamDefaultController<Uint8Array>,
  payload: Uint8Array,
  budget: { count: number; reached: boolean; closed: boolean },
  cap: number,
  closeOutputs: () => void,
): void {
  const remaining = Math.max(cap - budget.count, 0);
  const accepted = payload.slice(0, remaining);
  budget.count += accepted.byteLength;
  if (accepted.byteLength > 0) controller.enqueue(accepted);
  if (payload.byteLength > remaining || budget.count === cap) {
    budget.reached = true;
    closeOutputs();
  }
}

async function waitWithin<T>(promise: Promise<T>, durationMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const completed = await Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(
        () => {
          resolve(false);
        },
        Math.max(durationMs, 0),
      );
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return completed;
}

async function requireCleanupWithin(cleanup: () => Promise<void>, deadline: number): Promise<void> {
  try {
    const settled = await waitWithin(cleanup(), Math.max(deadline - Date.now(), 0));
    if (!settled) throw new Error("cleanup deadline expired");
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown cleanup failure";
    throw new Error(`slot must be retired: command cleanup could not be proven: ${detail}`, {
      cause: error,
    });
  }
}

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const item = await reader.read();
    if (item.done) return joinBytes(chunks);
    chunks.push(item.value);
  }
}

export async function runPodmanProcess(request: CommandRequest): Promise<CommandResult> {
  const result = streamPodmanProcess(request);
  const [stdout, stderr, exit] = await Promise.all([
    collectStream(result.stdout),
    collectStream(result.stderr),
    result.exited,
  ]);
  return {
    code: exit.rc,
    stdout,
    stderr,
    timedOut: exit.timedOut,
    outputLimitReached: exit.outputLimitReached,
    streamsClosedByBound: exit.streamsClosedByBound,
    cpuS: exit.cpuS,
    peakRssKiB: exit.peakRssKiB,
  };
}

export function streamPodmanProcess(request: StreamCommandRequest): StreamingCommandResult {
  const child = launchRequest(request);
  void child.exited.then(() => request.onExit?.());
  const cap = request.outputMaxBytes ?? DEFAULT_OUTPUT_MAX;
  const readers: [ProcessReader, ProcessReader] = [
    processReader(child.stdout),
    processReader(child.stderr),
  ];
  const controllers: (ReadableStreamDefaultController<Uint8Array> | undefined)[] = [];
  const closedOutputs = [false, false];
  const ended = [false, false];
  const budget = { count: 0, reached: false, closed: false };
  const metrics = new MetricsTail(request.metricsMarker, request.streamsClosedMarker);
  const streamProgress = createStreamProgress();
  let drainTask: Promise<void> | undefined;
  let pumping = false;
  const inFlight: (Promise<void> | undefined)[] = [];

  const drain = async (): Promise<void> => {
    if (drainTask !== undefined) {
      await drainTask;
      return;
    }
    pumping = true;
    drainTask = Promise.all(
      ([0, 1] as const).map(async (index): Promise<void> => {
        await inFlight[index];
        while (ended[index] !== true) {
          const controller = controllers[index];
          if (controller === undefined) return;
          await readOutput(index, controller);
        }
      }),
    ).then(() => undefined);
    await drainTask;
  };
  const closeOutputs = (): void => {
    if (budget.closed) return;
    budget.closed = true;
    for (const index of [0, 1] as const) {
      if (closedOutputs[index] === true) continue;
      controllers[index]?.close();
      closedOutputs[index] = true;
    }
    void drain().catch(() => undefined);
  };
  const finishOutput = (
    index: 0 | 1,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): void => {
    streamProgress.finish(index);
    ended[index] = true;
    const pending = index === 1 ? metrics.finish() : new Uint8Array();
    if (!budget.closed) {
      enqueueCapped(controller, pending, budget, cap, closeOutputs);
      if (closedOutputs[index] !== true) controller.close();
    }
    closedOutputs[index] = true;
  };
  const readOutput = async (
    index: 0 | 1,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): Promise<void> => {
    try {
      const result = await readers[index].read();
      if (result.done) {
        finishOutput(index, controller);
        return;
      }
      const payload = index === 1 ? metrics.push(result.value) : result.value;
      if (!budget.closed) enqueueCapped(controller, payload, budget, cap, closeOutputs);
    } catch (error) {
      ended[index] = true;
      streamProgress.finish(index);
      if (!budget.closed) controller.error(error);
      closeOutputs();
    }
  };
  const flushTail = (): void => {
    const controller = controllers[1];
    if (!budget.closed && closedOutputs[1] !== true && controller !== undefined)
      enqueueCapped(controller, metrics.finish(), budget, cap, closeOutputs);
  };
  const makeOutput = (index: 0 | 1): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>(
      {
        start(controller): void {
          controllers[index] = controller;
        },
        pull(controller): Promise<void> | undefined {
          if (budget.closed || pumping) return undefined;
          const task = readOutput(index, controller);
          inFlight[index] = task;
          return task;
        },
        cancel(): void {
          closedOutputs[index] = true;
          closeOutputs();
        },
      },
      { highWaterMark: 1 },
    );

  const stdout = makeOutput(0);
  const stderr = makeOutput(1);
  const input = streamInput(child, request.stdin);
  const exited = finishStream(
    child,
    request,
    readers,
    streamProgress,
    input,
    (): Promise<void> | undefined => drainTask,
    drain,
    closeOutputs,
    flushTail,
    budget,
    metrics,
  );
  return { stdout, stderr, exited };
}
