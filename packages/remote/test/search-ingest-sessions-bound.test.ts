import { describe, expect, test } from "bun:test";

import type { JournalEvent } from "../src/ops-chat/sessions/journal-schema.js";

import { sessionEventBus } from "../src/ops-chat/sessions/event-bus.js";
import { type IngestRecord, startSessionsIngest } from "../src/search/ingest/sessions.js";

type BoundedSessionsIngestOpts = Parameters<typeof startSessionsIngest>[0] & {
  maxQueuedBytes?: number;
  maxQueuedRecords?: number;
};

const started = (sessionId: string, goal: string): JournalEvent => ({
  type: "session_started" as const,
  ts: "2026-10-31T00:00:00.000Z",
  sessionId,
  goal,
  historyLen: 0,
  toolCount: 0,
});

const wait = (ms = 25): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const ids = (batch: IngestRecord[]): string[] => batch.map((record) => record.id);

const startBoundedSessionsIngest = (opts: BoundedSessionsIngestOpts): (() => void) =>
  startSessionsIngest(opts);

const createControllableSink = (): {
  calls: IngestRecord[][];
  release: () => void;
  sink: (batch: IngestRecord[]) => Promise<void>;
  stalled: boolean;
} => {
  const calls: IngestRecord[][] = [];
  const resolvers: (() => void)[] = [];
  const control = {
    calls,
    stalled: false,
    release(): void {
      for (const resolve of resolvers.splice(0)) resolve();
    },
    sink(batch: IngestRecord[]): Promise<void> {
      calls.push(batch);
      if (!control.stalled) return Promise.resolve();
      return new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    },
  };
  return control;
};

const createPublisher = (): {
  closeAll: () => void;
  publish: (sessionId: string, goal: string) => void;
} => {
  const created: string[] = [];
  return {
    closeAll(): void {
      for (const sessionId of created.splice(0)) sessionEventBus.close(sessionId);
    },
    publish(sessionId: string, goal: string): void {
      sessionEventBus.create(sessionId);
      sessionEventBus.publish(sessionId, started(sessionId, goal));
      created.push(sessionId);
    },
  };
};

describe("sessions ingest bound (#367)", () => {
  test("a stalled sink never has more than one flush in flight", async () => {
    const publisher = createPublisher();
    const control = createControllableSink();
    const stop = startBoundedSessionsIngest({ sink: control.sink, flushMs: 1 });
    try {
      control.stalled = true;
      publisher.publish("sb1-A", "alpha");
      await wait();
      publisher.publish("sb1-B", "bravo");
      await wait();
      publisher.publish("sb1-C", "charlie");
      await wait();
      expect(control.calls.length).toBe(1);
      expect(ids(control.calls[0] ?? [])).toEqual(["sb1-A::start"]);
      control.stalled = false;
      control.release();
      await wait();
      expect(control.calls.length).toBe(2);
      expect(ids(control.calls[1] ?? [])).toEqual(["sb1-B::start", "sb1-C::start"]);
    } finally {
      stop();
      publisher.closeAll();
    }
  });

  test("records queued behind a stalled sink are capped by count, keeping the newest", async () => {
    const publisher = createPublisher();
    const control = createControllableSink();
    const stop = startBoundedSessionsIngest({
      sink: control.sink,
      flushMs: 1,
      maxQueuedRecords: 3,
    });
    try {
      control.stalled = true;
      publisher.publish("sb2-X", "first");
      await wait();
      for (let i = 0; i < 10; i++) {
        publisher.publish(`sb2-q${String(i)}`, `queued ${String(i)}`);
      }
      control.stalled = false;
      control.release();
      await wait();
      expect(control.calls.length).toBe(2);
      expect(ids(control.calls[1] ?? [])).toEqual([
        "sb2-q7::start",
        "sb2-q8::start",
        "sb2-q9::start",
      ]);
    } finally {
      stop();
      publisher.closeAll();
    }
  });

  test("records queued behind a stalled sink are capped by bytes", async () => {
    const publisher = createPublisher();
    const control = createControllableSink();
    const stop = startBoundedSessionsIngest({
      sink: control.sink,
      flushMs: 1,
      maxQueuedBytes: 128,
    });
    try {
      control.stalled = true;
      publisher.publish("sb3-X", "first");
      await wait();
      for (let i = 0; i < 5; i++) {
        publisher.publish(`sb3-b${String(i)}`, "g".repeat(40));
      }
      control.stalled = false;
      control.release();
      await wait();
      const queued = control.calls.slice(1).flat();
      expect(queued.length).toBeGreaterThan(0);
      expect(queued.at(-1)?.id).toBe("sb3-b4::start");
      const queuedBytes = queued.reduce(
        (total, record) => total + Buffer.byteLength(record.id) + Buffer.byteLength(record.content),
        0,
      );
      expect(queuedBytes).toBeLessThanOrEqual(128);
    } finally {
      stop();
      publisher.closeAll();
    }
  });

  test("a single record larger than the byte cap is not queued", async () => {
    const publisher = createPublisher();
    const control = createControllableSink();
    const stop = startBoundedSessionsIngest({
      sink: control.sink,
      flushMs: 1,
      maxQueuedBytes: 128,
    });
    try {
      publisher.publish("sb4-L", "l".repeat(200));
      publisher.publish("sb4-S", "s".repeat(8));
      await wait();
      expect(control.calls.flat().map((record) => record.id)).toEqual(["sb4-S::start"]);
    } finally {
      stop();
      publisher.closeAll();
    }
  });

  test("a small record queued before an oversized one is still delivered", async () => {
    const publisher = createPublisher();
    const control = createControllableSink();
    const stop = startBoundedSessionsIngest({
      sink: control.sink,
      flushMs: 1,
      maxQueuedBytes: 128,
    });
    try {
      publisher.publish("sb7-S", "s".repeat(8));
      publisher.publish("sb7-L", "l".repeat(200));
      await wait();
      expect(control.calls.flat().map((record) => record.id)).toEqual(["sb7-S::start"]);
    } finally {
      stop();
      publisher.closeAll();
    }
  });

  test("the byte budget resets on each flush, so totals above the cap all deliver", async () => {
    const publisher = createPublisher();
    const control = createControllableSink();
    const stop = startBoundedSessionsIngest({
      sink: control.sink,
      flushMs: 1,
      maxQueuedBytes: 128,
    });
    try {
      const expected: string[] = [];
      for (let i = 0; i < 6; i++) {
        publisher.publish(`sb8-r${String(i)}`, "r".repeat(40));
        expected.push(`sb8-r${String(i)}::start`);
        await wait();
      }
      expect(control.calls.length).toBe(6);
      expect(control.calls.flat().map((record) => record.id)).toEqual(expected);
    } finally {
      stop();
      publisher.closeAll();
    }
  });

  test("stop during a stalled flush delivers what was queued once, after the flush settles", async () => {
    const publisher = createPublisher();
    const control = createControllableSink();
    // A flushMs far longer than the waits below means only the stopped tail
    // of the settling flush can deliver sb5-B in time; a re-armed timer cannot.
    const flushMs = 100;
    const stop = startBoundedSessionsIngest({ sink: control.sink, flushMs });
    try {
      control.stalled = true;
      publisher.publish("sb5-A", "alpha");
      await wait(flushMs + 25);
      expect(control.calls.length).toBe(1);
      publisher.publish("sb5-B", "bravo");
      stop();
      expect(control.calls.length).toBe(1);
      control.stalled = false;
      control.release();
      await wait();
      expect(control.calls.length).toBe(2);
      expect(ids(control.calls[1] ?? [])).toEqual(["sb5-B::start"]);
      await wait(flushMs + 25);
      expect(control.calls.length).toBe(2);
      publisher.publish("sb5-C", "charlie");
      await wait();
      expect(control.calls.length).toBe(2);
    } finally {
      stop();
      publisher.closeAll();
    }
  });

  test("default bounds still deliver a 1000-record burst", async () => {
    const publisher = createPublisher();
    const delivered: IngestRecord[] = [];
    const stop = startSessionsIngest({
      sink: (batch) => {
        delivered.push(...batch);
        return Promise.resolve();
      },
      flushMs: 1,
    });
    try {
      for (let i = 0; i < 1000; i++) {
        const sessionId = `sb6-${String(i)}`;
        publisher.publish(sessionId, `burst ${String(i)}`);
        sessionEventBus.close(sessionId);
      }
      await wait(40);
      expect(delivered.length).toBe(1000);
    } finally {
      stop();
      publisher.closeAll();
    }
  });
});
