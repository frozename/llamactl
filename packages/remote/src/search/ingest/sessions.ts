import type { JournalEvent } from "../../ops-chat/sessions/journal-schema.js";

// packages/remote/src/search/ingest/sessions.ts
import { sessionEventBus } from "../../ops-chat/sessions/event-bus.js";

export interface IngestRecord {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
}

/** Ceiling on records buffered between flushes; the oldest drop first. */
export const SESSIONS_INGEST_MAX_QUEUED_RECORDS = 4096;
/** Ceiling on buffered record bytes between flushes; the oldest drop first. */
export const SESSIONS_INGEST_MAX_QUEUED_BYTES = 4 * 1024 * 1024;

export interface SessionsIngestOpts {
  sink: (records: IngestRecord[]) => Promise<void>;
  flushMs?: number;
  /** Subscribe globally to all sessions; default true. */
  global?: boolean;
  /** Records held in memory while a flush stalls; default 4096. */
  maxQueuedRecords?: number;
  /** Bytes held in memory while a flush stalls; default 4 MiB. */
  maxQueuedBytes?: number;
}

function recordSize(record: IngestRecord): number {
  return Buffer.byteLength(record.id) + Buffer.byteLength(record.content);
}

function recordFor(event: JournalEvent, sessionId?: string): IngestRecord | null {
  if (event.type === "session_started") {
    if (!event.goal) return null;
    return {
      id: `${event.sessionId}::start`,
      content: event.goal,
      metadata: {
        sessionId: event.sessionId,
        goal: event.goal,
        startedAt: event.ts,
        where: "goal",
      },
    };
  }
  if (event.type === "plan_proposed") {
    const owningSessionId = sessionId ?? "?";
    const argsText = JSON.stringify(readStepArgs(event.step));
    const text = [event.reasoning, argsText].filter(Boolean).join("\n");
    if (!text.trim()) return null;
    return {
      id: `${owningSessionId}::${event.stepId}`,
      content: text,
      metadata: {
        sessionId: owningSessionId,
        stepId: event.stepId,
        iteration: event.iteration,
        where: `iteration #${String(event.iteration + 1)}`,
      },
    };
  }
  return null;
}

export function startSessionsIngest(opts: SessionsIngestOpts): () => void {
  const flushMs = opts.flushMs ?? 250;
  const maxQueuedRecords = opts.maxQueuedRecords ?? SESSIONS_INGEST_MAX_QUEUED_RECORDS;
  const maxQueuedBytes = opts.maxQueuedBytes ?? SESSIONS_INGEST_MAX_QUEUED_BYTES;
  let queue: IngestRecord[] = [];
  let queuedBytes = 0;
  let timer: NodeJS.Timeout | null = null;
  let inflight = false;
  let stopped = false;

  // Clearing the timer before the early returns is load-bearing: a timer that
  // fires during a stalled flush must leave `timer` null so the flush that
  // follows can re-arm it, otherwise queued records would be stranded.
  const flush = async (): Promise<void> => {
    timer = null;
    if (inflight) return;
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    queuedBytes = 0;
    inflight = true;
    try {
      await opts.sink(batch);
    } catch {
      /* swallow — ingest is best-effort */
    } finally {
      inflight = false;
    }
    if (queue.length === 0) return;
    // A stopped ingest delivers whatever landed during the last flush exactly
    // once, then stays silent; a running one keeps the timer chain alive.
    if (stopped) {
      await flush();
      return;
    }
    timer ??= setTimeout(() => void flush(), flushMs);
  };

  const enqueue = (record: IngestRecord): void => {
    const size = recordSize(record);
    if (size > maxQueuedBytes) return;
    queue.push(record);
    queuedBytes += size;
    while (queue.length > maxQueuedRecords || queuedBytes > maxQueuedBytes) {
      const dropped = queue.shift();
      if (dropped === undefined) break;
      queuedBytes -= recordSize(dropped);
    }
  };

  const unsubscribe = sessionEventBus.subscribeAll((sessionId, event) => {
    const r = recordFor(event, sessionId);
    if (!r) return;
    enqueue(r);
    timer ??= setTimeout(() => void flush(), flushMs);
  });

  return (): void => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    unsubscribe();
    // An in-flight flush's own tail delivers the remainder; flushing now would
    // hand the sink the same records twice.
    if (!inflight) void flush();
  };
}

function readStepArgs(step: unknown): Record<string, unknown> {
  if (!step || typeof step !== "object") return {};
  const maybe = step as { args?: unknown };
  return maybe.args && typeof maybe.args === "object"
    ? (maybe.args as Record<string, unknown>)
    : {};
}
