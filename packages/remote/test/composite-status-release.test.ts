import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CompositeApplyEvent } from "../src/composite/types.js";

import {
  compositeEvents,
  _resetForTests as resetCompositeEvents,
} from "../src/composite/event-bus.js";
import { router } from "../src/router.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

let runtimeDir = "";
let subscribeCalls = 0;
let unsubCalls = 0;
const originalEnv = { ...process.env };

const settle = <T>(p: Promise<T>, ms = 300): Promise<"settled" | "hung"> =>
  Promise.race([
    p.then(() => "settled" as const),
    new Promise<"hung">((resolve) => {
      setTimeout(() => {
        resolve("hung");
      }, ms);
    }),
  ]);

async function collectEvents(
  iter: AsyncIterable<CompositeApplyEvent>,
): Promise<CompositeApplyEvent[]> {
  const out: CompositeApplyEvent[] = [];
  for await (const ev of iter) {
    out.push(ev);
    if (ev.type === "done") break;
  }
  return out;
}

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-composite-release-"));
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LLAMACTL_COMPOSITES_DIR: join(runtimeDir, "composites"),
    LLAMACTL_CONFIG: join(runtimeDir, "config"),
  });
  resetCompositeEvents();
  subscribeCalls = 0;
  unsubCalls = 0;
  const originalSubscribe = compositeEvents.subscribe;
  compositeEvents.subscribe = (name, listener) => {
    subscribeCalls += 1;
    const originalUnsub = originalSubscribe(name, listener);
    return (): void => {
      unsubCalls += 1;
      originalUnsub();
    };
  };
});

afterEach(() => {
  resetCompositeEvents();
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
});

describe("compositeStatus listener release", () => {
  test("returning the iterator mid-run releases the bus listener promptly", async () => {
    const progress: CompositeApplyEvent = {
      type: "component-start",
      ref: { kind: "service", name: "svc-1" },
    };
    try {
      compositeEvents.startRun("rel-a");
      compositeEvents.emit("rel-a", progress);
      const caller = router.createCaller({});
      const iterable = (await caller.compositeStatus({
        name: "rel-a",
      })) as AsyncIterable<CompositeApplyEvent>;
      const it = iterable[Symbol.asyncIterator]();
      const first = await it.next();
      expect(first.value).toEqual(progress);
      expect(await settle(it.return!(undefined))).toBe("settled");
      expect(unsubCalls).toBe(1);
    } finally {
      compositeEvents.emit("rel-a", { type: "done", ok: true });
      compositeEvents.endRun("rel-a");
    }
  }, 3_000);

  test("a pre-aborted client signal ends the live stream without waiting for done", async () => {
    const ac = new AbortController();
    ac.abort();
    try {
      compositeEvents.startRun("rel-b");
      const caller = router.createCaller({}, { signal: ac.signal });
      const iterable = (await caller.compositeStatus({
        name: "rel-b",
      })) as AsyncIterable<CompositeApplyEvent>;
      const collect = (async (): Promise<void> => {
        for await (const ev of iterable) {
          if (ev.type === "done") break;
        }
      })();
      expect(await settle(collect)).toBe("settled");
      expect(unsubCalls).toBe(subscribeCalls);
    } finally {
      compositeEvents.emit("rel-b", { type: "done", ok: true });
      compositeEvents.endRun("rel-b");
    }
  }, 3_000);

  test("a live subscriber still receives replay then done and detaches once", async () => {
    const progress: CompositeApplyEvent = {
      type: "component-start",
      ref: { kind: "service", name: "svc-1" },
    };
    try {
      compositeEvents.startRun("rel-c");
      compositeEvents.emit("rel-c", progress);
      const caller = router.createCaller({});
      const iterable = (await caller.compositeStatus({
        name: "rel-c",
      })) as AsyncIterable<CompositeApplyEvent>;
      const collected = collectEvents(iterable);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 10);
      });
      const done: CompositeApplyEvent = { type: "done", ok: true };
      compositeEvents.emit("rel-c", done);
      expect(await collected).toEqual([progress, done]);
      expect(unsubCalls).toBe(1);
    } finally {
      compositeEvents.emit("rel-c", { type: "done", ok: true });
      compositeEvents.endRun("rel-c");
    }
  }, 3_000);

  test("an abort landing right after the first next() still releases the listener", async () => {
    const ac = new AbortController();
    try {
      compositeEvents.startRun("race");
      const caller = router.createCaller({}, { signal: ac.signal });
      const iterable = (await caller.compositeStatus({
        name: "race",
      })) as AsyncIterable<CompositeApplyEvent>;
      const it = iterable[Symbol.asyncIterator]();
      const pending = it.next();
      ac.abort();
      expect(await settle(pending)).toBe("settled");
      expect(subscribeCalls).toBe(1);
      expect(unsubCalls).toBe(1);
    } finally {
      compositeEvents.emit("race", { type: "done", ok: true });
      compositeEvents.endRun("race");
    }
  }, 3_000);

  test("a done already in the replay buffer of a live run ends the stream and detaches", async () => {
    const done: CompositeApplyEvent = { type: "done", ok: true };
    try {
      compositeEvents.startRun("replay-done");
      compositeEvents.emit("replay-done", done);
      const caller = router.createCaller({});
      const iterable = (await caller.compositeStatus({
        name: "replay-done",
      })) as AsyncIterable<CompositeApplyEvent>;
      const it = iterable[Symbol.asyncIterator]();
      const first = await it.next();
      expect(first.value).toEqual(done);
      expect(await settle(it.return!(undefined))).toBe("settled");
      expect(subscribeCalls).toBe(1);
      expect(unsubCalls).toBe(1);
    } finally {
      compositeEvents.endRun("replay-done");
    }
  }, 3_000);
});
