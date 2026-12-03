import { describe, expect, test } from "bun:test";

import type { CompositeApplyEvent } from "../src/composite/types.js";

import {
  COMPOSITE_MAX_EVENTS_PER_RUN,
  createCompositeEventBus,
} from "../src/composite/event-bus.js";

function ev(n: number): CompositeApplyEvent {
  return {
    type: "component-start",
    ref: { kind: "service", name: `svc-${String(n)}` },
  };
}

describe("composite event bus terminal events at the buffer cap", () => {
  test("a terminal done is delivered to a live subscriber after the buffer cap", () => {
    const bus = createCompositeEventBus();
    const got: CompositeApplyEvent[] = [];
    bus.startRun("s");
    bus.subscribe("s", (event) => {
      got.push(event);
    });
    for (let i = 0; i < COMPOSITE_MAX_EVENTS_PER_RUN; i += 1) {
      bus.emit("s", ev(i));
    }
    bus.emit("s", { type: "done", ok: true });
    expect(got.at(-1)).toEqual({ type: "done", ok: true });
  }, 3_000);

  test("the capped run still records its terminal done for late replay", () => {
    const bus = createCompositeEventBus();
    bus.startRun("s");
    for (let i = 0; i < COMPOSITE_MAX_EVENTS_PER_RUN; i += 1) {
      bus.emit("s", ev(i));
    }
    const done: CompositeApplyEvent = { type: "done", ok: true };
    bus.emit("s", done);
    bus.endRun("s");
    expect(bus.currentRun("s")?.events.length).toBe(COMPOSITE_MAX_EVENTS_PER_RUN + 1);
    expect(bus.currentRun("s")?.events.at(-1)).toEqual(done);
    const late: CompositeApplyEvent[] = [];
    bus.subscribe("s", (event) => {
      late.push(event);
    });
    expect(late.at(-1)).toEqual(done);
  }, 3_000);

  test("only one done passes the cap; progress events past the cap stay dropped", () => {
    const bus = createCompositeEventBus();
    bus.startRun("s");
    for (let i = 0; i < COMPOSITE_MAX_EVENTS_PER_RUN + 5; i += 1) {
      bus.emit("s", ev(i));
    }
    bus.emit("s", { type: "done", ok: false });
    bus.emit("s", { type: "done", ok: true });
    bus.emit("s", ev(COMPOSITE_MAX_EVENTS_PER_RUN + 6));
    const events = bus.currentRun("s")?.events;
    expect(events?.length).toBe(COMPOSITE_MAX_EVENTS_PER_RUN + 1);
    expect(events?.at(-1)).toEqual({ type: "done", ok: false });
  }, 3_000);

  test("a done below the cap is recorded once, as before", () => {
    const bus = createCompositeEventBus();
    bus.startRun("s");
    bus.emit("s", ev(1));
    bus.emit("s", ev(2));
    bus.emit("s", { type: "done", ok: true });
    const events = bus.currentRun("s")?.events;
    expect(events?.length).toBe(3);
    expect(events?.at(-1)).toEqual({ type: "done", ok: true });
  }, 3_000);
});
