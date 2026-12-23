// #517: on macOS, Bun's node:child_process lost both stdout and the 'exit'
// event of a fake llama-bench that had exited and been reaped, so
// defaultRunCli's promise never settled. These tests drive createRunCli with
// a fake child and fake timers/liveness probe, so the lost-event path runs
// deterministically without depending on that runtime bug.
import type { spawn } from "node:child_process";

import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import {
  type BenchEvent,
  createRunCli,
  LOST_EXIT_CODE,
  type LostExitWatchDeps,
  pidIsAlive,
  type SpawnResult,
  watchForLostExit,
} from "../src/bench/runner.js";

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 424242;
  readonly kills: string[] = [];
  kill(sig: string): boolean {
    this.kills.push(sig);
    return true;
  }
}

class FakeClock {
  now = 0;
  alive = true;
  private readonly timers = new Map<number, { fn: () => void; ms: number; next: number }>();
  private nextId = 1;
  cleared: number[] = [];

  readonly deps: LostExitWatchDeps = {
    isAlive: () => this.alive,
    setInterval: (fn, ms) => {
      const id = this.nextId++;
      this.timers.set(id, { fn, ms, next: this.now + ms });
      return id;
    },
    clearInterval: (handle) => {
      this.cleared.push(handle as number);
      this.timers.delete(handle as number);
    },
    now: () => this.now,
  };

  get active(): number {
    return this.timers.size;
  }

  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      let due: { id: number; next: number } | null = null;
      for (const [id, t] of this.timers) {
        if (t.next <= end && (due === null || t.next < due.next)) due = { id, next: t.next };
      }
      if (due === null) break;
      const timer = this.timers.get(due.id);
      if (timer === undefined) break;
      this.now = due.next;
      timer.next += timer.ms;
      timer.fn();
    }
    this.now = end;
  }
}

function harness(): {
  child: FakeChild;
  clock: FakeClock;
  run: ReturnType<typeof createRunCli>;
} {
  const child = new FakeChild();
  const clock = new FakeClock();
  const run = createRunCli({
    spawn: (() => child) as unknown as typeof spawn,
    lostExit: { pollMs: 1_000, graceMs: 2_000, deps: clock.deps },
  });
  return { child, clock, run };
}

async function flush(): Promise<void> {
  await new Promise((r) => setImmediate(r));
}

function track(p: Promise<SpawnResult>): { result: SpawnResult | null; error: unknown } {
  const state: { result: SpawnResult | null; error: unknown } = { result: null, error: null };
  p.then(
    (r) => {
      state.result = r;
    },
    (e: unknown) => {
      state.error = e;
    },
  );
  return state;
}

describe("#517 createRunCli lost exit event", () => {
  test("a child that is gone with no exit event settles after the grace, naming the pid", async () => {
    const { child, clock, run } = harness();
    const events: BenchEvent[] = [];
    const state = track(run("/bin/llama-bench", ["-m", "x"], (e) => events.push(e)));
    child.emit("spawn");
    clock.advance(5_000);
    await flush();
    expect(state.result).toBeNull();

    // The child exits and is reaped, but neither stdout nor 'exit' arrives.
    clock.alive = false;
    clock.advance(1_000);
    await flush();
    expect(state.result).toBeNull(); // first gone sighting starts the grace
    clock.advance(2_000);
    await flush();

    expect(state.error).toBeNull();
    expect(state.result?.code).toBe(LOST_EXIT_CODE);
    expect(state.result?.code).not.toBe(0);
    expect(state.result?.stderr).toContain("pid 424242");
    expect(state.result?.stderr).toContain("exit event was lost");
    expect(events.filter((e) => e.type === "exit")).toEqual([
      { type: "exit", code: LOST_EXIT_CODE },
    ]);
    expect(clock.active).toBe(0);
  });

  test("a late exit event after the lost-exit settle does not settle or emit again", async () => {
    const { child, clock, run } = harness();
    const events: BenchEvent[] = [];
    const state = track(run("/bin/llama-bench", [], (e) => events.push(e)));
    child.emit("spawn");
    clock.alive = false;
    clock.advance(3_000);
    await flush();
    expect(state.result?.code).toBe(LOST_EXIT_CODE);

    child.emit("exit", 0);
    child.emit("error", new Error("late"));
    await flush();
    expect(events.filter((e) => e.type === "exit")).toHaveLength(1);
    expect(state.result?.code).toBe(LOST_EXIT_CODE);
    expect(state.error).toBeNull();
  });

  test("a normal exit clears the liveness interval and the abort listener", async () => {
    const { child, clock, run } = harness();
    const ac = new AbortController();
    const events: BenchEvent[] = [];
    const state = track(run("/bin/llama-bench", [], (e) => events.push(e), ac.signal));
    child.emit("spawn");
    expect(clock.active).toBe(1);
    child.stdout.write('{"avg_ts":1}\n');
    child.emit("exit", 0);
    await flush();
    expect(state.result?.code).toBe(0);
    expect(clock.active).toBe(0);

    // A later pid disappearance must not re-settle.
    clock.alive = false;
    clock.advance(10_000);
    await flush();
    expect(events.filter((e) => e.type === "exit")).toHaveLength(1);

    ac.abort();
    expect(child.kills).toEqual([]);
  });

  test("a child 'error' rejects once and releases the interval and the abort listener", async () => {
    const { child, clock, run } = harness();
    const ac = new AbortController();
    const events: BenchEvent[] = [];
    const state = track(run("/bin/llama-bench", [], (e) => events.push(e), ac.signal));
    child.emit("spawn");
    expect(clock.active).toBe(1);

    const err = new Error("spawn EACCES");
    child.emit("error", err);
    await flush();
    expect(state.error).toBe(err);
    expect(state.result).toBeNull();
    expect(clock.active).toBe(0);
    expect(clock.cleared).toHaveLength(1);

    // The abort listener is gone: aborting now must not kill the child.
    ac.abort();
    expect(child.kills).toEqual([]);

    // Neither a lost-exit trigger nor a late 'exit' settles or emits again.
    clock.alive = false;
    clock.advance(10_000);
    child.emit("exit", 0);
    await flush();
    expect(events.filter((e) => e.type === "exit")).toEqual([]);
    expect(events.filter((e) => e.type === "stderr")).toEqual([]);
    expect(state.result).toBeNull();
    expect(state.error).toBe(err);
  });

  test("a child 'error' before spawn rejects and a later spawn starts no watchdog", async () => {
    const { child, clock, run } = harness();
    const ac = new AbortController();
    const events: BenchEvent[] = [];
    const state = track(run("/bin/llama-bench", [], (e) => events.push(e), ac.signal));
    const err = new Error("spawn ENOENT");
    child.emit("error", err);
    await flush();
    expect(state.error).toBe(err);

    child.emit("spawn");
    expect(clock.active).toBe(0);
    ac.abort();
    expect(child.kills).toEqual([]);
    clock.alive = false;
    clock.advance(10_000);
    child.emit("exit", 1);
    await flush();
    expect(events.filter((e) => e.type === "exit")).toEqual([]);
    expect(state.result).toBeNull();
  });

  test("a child that stays alive is never settled by the watchdog", async () => {
    const { child, clock, run } = harness();
    const state = track(run("/bin/llama-bench", []));
    child.emit("spawn");
    clock.advance(60_000);
    await flush();
    expect(state.result).toBeNull();
    expect(clock.active).toBe(1);
    child.emit("exit", 0);
    await flush();
    expect(state.result?.code).toBe(0);
    expect(clock.active).toBe(0);
  });
});

describe("#517 watchForLostExit", () => {
  test("a pid that reappears resets the grace window", () => {
    const clock = new FakeClock();
    let lost = 0;
    watchForLostExit(
      1,
      () => {
        lost += 1;
      },
      { pollMs: 1_000, graceMs: 2_000, deps: clock.deps },
    );
    clock.alive = false;
    clock.advance(2_000); // gone since t=1000, 1000ms elapsed
    clock.alive = true;
    clock.advance(1_000); // reset
    clock.alive = false;
    clock.advance(2_000); // gone since t=4000, 1000ms elapsed
    expect(lost).toBe(0);
    clock.advance(1_000);
    expect(lost).toBe(1);
    clock.advance(10_000);
    expect(lost).toBe(1);
    expect(clock.active).toBe(0);
  });

  test("stop clears the interval and is idempotent", () => {
    const clock = new FakeClock();
    let lost = 0;
    const stop = watchForLostExit(
      1,
      () => {
        lost += 1;
      },
      { deps: clock.deps },
    );
    stop();
    stop();
    expect(clock.cleared).toHaveLength(1);
    expect(clock.active).toBe(0);
    expect(lost).toBe(0);
  });

  test("pidIsAlive reports this process alive and an unused pid gone", () => {
    expect(pidIsAlive(process.pid)).toBe(true);
    expect(pidIsAlive(2 ** 22 + 12_345)).toBe(false);
  });
});
