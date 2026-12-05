/**
 * #335 batch 133 — unit contract for the quiet-swap window. The window is
 * the only thing that lets an owner treat "swap has been idle long enough"
 * as a launch permit, so every boundary is pinned here: the pending state on
 * the first valid sample, the exact QUIET_SWAP_WINDOW_MS elapse, the max-gap
 * ceiling on both clocks (inclusive boundary, one-ms-over restarts), the
 * stale/future observation rule, invalid counter shapes, identity regressions
 * (source, boot session, backwards counters or clocks) that clear the window,
 * the Active/Grew precedence over further quiet time, and clear() itself.
 * Fixtures are plain ManagedCapacitySample values; nothing spawns.
 */
import type { ManagedCapacitySample } from "@llamactl/core/resources/managed-capacity";

import { expect, test } from "bun:test";

import {
  QUIET_SWAP_PENDING,
  QUIET_SWAP_WINDOW_MS,
  QuietSwapWindow,
} from "../../src/residency/quiet-swap.js";

const BASE_MS = 1_000_000;
/** Mirrors the module-private MAX_GAP_MS in quiet-swap.ts. */
const MAX_GAP_MS = 5_000;
const GiB = 1024 ** 3;

interface SampleOptions {
  source?: ManagedCapacitySample["source"];
  observedAtMs?: number;
  monotonicAtMs?: number;
  inPages?: number;
  outPages?: number;
  swapUsedBytes?: number | null;
  bootSessionId?: string;
}

function sample(options: SampleOptions = {}): ManagedCapacitySample {
  const {
    source = "linux-procfs",
    observedAtMs = BASE_MS,
    monotonicAtMs = BASE_MS,
    inPages = 0,
    outPages = 0,
    swapUsedBytes = 0,
    bootSessionId,
  } = options;
  return {
    source,
    observedAtMs,
    physicalBytes: 64 * GiB,
    availableBytes: 56 * GiB,
    scope: { kind: "host-physical" },
    pressure: "normal",
    swapUsedBytes,
    swapIo: {
      monotonicAtMs,
      inPages,
      outPages,
      ...(bootSessionId !== undefined ? { bootSessionId } : {}),
    },
  };
}

function flat(monotonicAtMs: number, observedAtMs = monotonicAtMs): ManagedCapacitySample {
  return sample({ monotonicAtMs, observedAtMs, inPages: 3, outPages: 2, swapUsedBytes: 4096 });
}

test("the first valid sample opens a pending window instead of claiming quiet", () => {
  const quiet = new QuietSwapWindow();
  expect(quiet.check(sample(), BASE_MS)).toBe(QUIET_SWAP_PENDING);
});

test("a flat window stays pending until the full QUIET_SWAP_WINDOW_MS elapses", () => {
  const quiet = new QuietSwapWindow();
  expect(quiet.check(flat(BASE_MS), BASE_MS)).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(flat(BASE_MS + QUIET_SWAP_WINDOW_MS - 1), BASE_MS + QUIET_SWAP_WINDOW_MS - 1),
  ).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(flat(BASE_MS + QUIET_SWAP_WINDOW_MS), BASE_MS + QUIET_SWAP_WINDOW_MS),
  ).toBeUndefined();
  expect(
    quiet.check(flat(BASE_MS + 2 * QUIET_SWAP_WINDOW_MS), BASE_MS + 2 * QUIET_SWAP_WINDOW_MS),
  ).toBeUndefined();
});

test("a max-gap clock gap is inclusive; one monotonic millisecond over restarts the window", () => {
  const quiet = new QuietSwapWindow();
  expect(quiet.check(flat(BASE_MS), BASE_MS)).toBe(QUIET_SWAP_PENDING);
  expect(quiet.check(flat(BASE_MS + MAX_GAP_MS), BASE_MS + MAX_GAP_MS)).toBeUndefined();
  // Only the monotonic clock jumps past the ceiling; the wall clock moves 1s.
  const restarted = BASE_MS + 2 * MAX_GAP_MS + 1;
  const observed = BASE_MS + MAX_GAP_MS + 1_000;
  expect(quiet.check(flat(restarted, observed), observed)).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(
      flat(restarted + QUIET_SWAP_WINDOW_MS - 1, observed + QUIET_SWAP_WINDOW_MS - 1),
      observed + QUIET_SWAP_WINDOW_MS - 1,
    ),
  ).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(
      flat(restarted + QUIET_SWAP_WINDOW_MS, observed + QUIET_SWAP_WINDOW_MS),
      observed + QUIET_SWAP_WINDOW_MS,
    ),
  ).toBeUndefined();
});

test("a wall-clock gap past the ceiling restarts the window even when monotonic time is continuous", () => {
  const quiet = new QuietSwapWindow();
  expect(quiet.check(flat(BASE_MS, BASE_MS), BASE_MS)).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(flat(BASE_MS + 1_000, BASE_MS + MAX_GAP_MS + 1), BASE_MS + MAX_GAP_MS + 1),
  ).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(flat(BASE_MS + 1_999, BASE_MS + MAX_GAP_MS + 999), BASE_MS + MAX_GAP_MS + 999),
  ).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(flat(BASE_MS + 2_000, BASE_MS + MAX_GAP_MS + 1_000), BASE_MS + MAX_GAP_MS + 1_000),
  ).toBeUndefined();
});

test("an equal wall clock with strictly later monotonic time keeps the window continuous", () => {
  // A coarse wall clock can repeat a reading while monotonic time advances; that
  // is not a regression, so the window neither goes unknown nor restarts.
  const quiet = new QuietSwapWindow();
  expect(quiet.check(flat(BASE_MS, BASE_MS), BASE_MS)).toBe(QUIET_SWAP_PENDING);
  expect(quiet.check(flat(BASE_MS + 500, BASE_MS), BASE_MS)).toBe(QUIET_SWAP_PENDING);
  expect(quiet.check(flat(BASE_MS + QUIET_SWAP_WINDOW_MS, BASE_MS), BASE_MS)).toBeUndefined();
});

test("an observation exactly at the max age is valid; one millisecond older or in the future is unknown", () => {
  // Each case gets a fresh window so only the age rule can decide the result.
  expect(
    new QuietSwapWindow().check(
      sample({ observedAtMs: BASE_MS - MAX_GAP_MS, monotonicAtMs: BASE_MS - MAX_GAP_MS }),
      BASE_MS,
    ),
  ).toBe(QUIET_SWAP_PENDING);
  expect(
    new QuietSwapWindow().check(
      sample({ observedAtMs: BASE_MS - MAX_GAP_MS - 1, monotonicAtMs: BASE_MS - MAX_GAP_MS - 1 }),
      BASE_MS,
    ),
  ).toBe("SwapIoUnknown");
  expect(new QuietSwapWindow().check(sample({ observedAtMs: BASE_MS + 1 }), BASE_MS)).toBe(
    "SwapIoUnknown",
  );
});

test("a sample without swap io is unknown and never opens a window", () => {
  const quiet = new QuietSwapWindow();
  const missingSwapIo: ManagedCapacitySample = {
    source: "linux-procfs",
    observedAtMs: BASE_MS,
    physicalBytes: 64 * GiB,
    availableBytes: 56 * GiB,
    scope: { kind: "host-physical" },
    pressure: "normal",
    swapUsedBytes: 0,
  };
  expect(quiet.check(missingSwapIo, BASE_MS)).toBe("SwapIoUnknown");
  expect(quiet.check(sample(), BASE_MS)).toBe(QUIET_SWAP_PENDING);
});

test("null, negative, fractional or non-finite counters and monotonic time are unknown", () => {
  const badShapes: [string, SampleOptions][] = [];
  for (const bad of [
    -1,
    1.5,
    Number.NaN,
    Number.MAX_SAFE_INTEGER + 1,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    badShapes.push(
      [`inPages ${String(bad)}`, { inPages: bad }],
      [`outPages ${String(bad)}`, { outPages: bad }],
      [`swapUsedBytes ${String(bad)}`, { swapUsedBytes: bad }],
    );
  }
  // monotonicAtMs only requires a finite, non-negative value, so 1.5 stays valid there.
  for (const bad of [-1, Number.NaN]) {
    badShapes.push([`monotonicAtMs ${String(bad)}`, { monotonicAtMs: bad }]);
  }
  badShapes.push(["swapUsedBytes null", { swapUsedBytes: null }]);
  for (const [label, options] of badShapes) {
    const quiet = new QuietSwapWindow();
    expect(quiet.check(sample(options), BASE_MS), label).toBe("SwapIoUnknown");
  }
});

test("darwin samples need a boot session; a changed boot session is unknown and restarts", () => {
  const quiet = new QuietSwapWindow();
  expect(quiet.check(sample({ source: "darwin-vm" }), BASE_MS)).toBe("SwapIoUnknown");
  expect(quiet.check(sample({ source: "darwin-vm", bootSessionId: "boot-a" }), BASE_MS)).toBe(
    QUIET_SWAP_PENDING,
  );
  expect(
    quiet.check(
      sample({ source: "darwin-vm", bootSessionId: "boot-b", monotonicAtMs: BASE_MS + 500 }),
      BASE_MS + 500,
    ),
  ).toBe("SwapIoUnknown");
  expect(
    quiet.check(
      sample({ source: "darwin-vm", bootSessionId: "boot-a", monotonicAtMs: BASE_MS + 600 }),
      BASE_MS + 600,
    ),
  ).toBe(QUIET_SWAP_PENDING);
});

test("a source switch in either direction is unknown", () => {
  // Same boot session, strictly later clocks and flat counters: only the source differs.
  const later = BASE_MS + 100;
  const linuxThenDarwin = new QuietSwapWindow();
  expect(linuxThenDarwin.check(sample({ bootSessionId: "boot-a" }), BASE_MS)).toBe(
    QUIET_SWAP_PENDING,
  );
  expect(
    linuxThenDarwin.check(
      sample({
        source: "darwin-vm",
        bootSessionId: "boot-a",
        monotonicAtMs: later,
        observedAtMs: later,
      }),
      later,
    ),
  ).toBe("SwapIoUnknown");
  const darwinThenLinux = new QuietSwapWindow();
  expect(
    darwinThenLinux.check(sample({ source: "darwin-vm", bootSessionId: "boot-a" }), BASE_MS),
  ).toBe(QUIET_SWAP_PENDING);
  expect(
    darwinThenLinux.check(
      sample({ bootSessionId: "boot-a", monotonicAtMs: later, observedAtMs: later }),
      later,
    ),
  ).toBe("SwapIoUnknown");
});

test("backwards counters or clocks are unknown and the window restarts from the next valid sample", () => {
  const regressions: [string, ManagedCapacitySample][] = [
    ["in pages fell", sample({ monotonicAtMs: BASE_MS + 100, inPages: 2, outPages: 2 })],
    ["out pages fell", sample({ monotonicAtMs: BASE_MS + 100, inPages: 3, outPages: 1 })],
    ["monotonic time repeated", sample({ monotonicAtMs: BASE_MS, inPages: 4, outPages: 2 })],
    [
      "monotonic time ran backwards",
      sample({ monotonicAtMs: BASE_MS - 1, inPages: 4, outPages: 2 }),
    ],
    [
      "wall clock ran backwards",
      sample({ monotonicAtMs: BASE_MS + 100, observedAtMs: BASE_MS - 1, inPages: 4, outPages: 2 }),
    ],
  ];
  for (const [label, regressing] of regressions) {
    const quiet = new QuietSwapWindow();
    expect(quiet.check(flat(BASE_MS), BASE_MS), label).toBe(QUIET_SWAP_PENDING);
    expect(quiet.check(regressing, BASE_MS + 100), label).toBe("SwapIoUnknown");
    const resumed = BASE_MS + 200;
    expect(quiet.check(flat(resumed), resumed), label).toBe(QUIET_SWAP_PENDING);
    expect(
      quiet.check(flat(resumed + QUIET_SWAP_WINDOW_MS), resumed + QUIET_SWAP_WINDOW_MS),
      label,
    ).toBeUndefined();
  }
});

test("page growth is active swap io, takes precedence over used-byte growth, and restarts the window", () => {
  const quiet = new QuietSwapWindow();
  expect(quiet.check(sample({ inPages: 10, outPages: 5, swapUsedBytes: 4096 }), BASE_MS)).toBe(
    QUIET_SWAP_PENDING,
  );
  const active = BASE_MS + 100;
  expect(
    quiet.check(
      sample({
        inPages: 11,
        outPages: 5,
        swapUsedBytes: 8192,
        monotonicAtMs: active,
        observedAtMs: active,
      }),
      active,
    ),
  ).toBe("SwapIoActive");
  expect(
    quiet.check(
      sample({
        inPages: 11,
        outPages: 6,
        swapUsedBytes: 8192,
        monotonicAtMs: active + 100,
        observedAtMs: active + 100,
      }),
      active + 100,
    ),
  ).toBe("SwapIoActive");
  expect(
    quiet.check(
      sample({
        inPages: 11,
        outPages: 6,
        swapUsedBytes: 8192,
        monotonicAtMs: active + 1_099,
        observedAtMs: active + 1_099,
      }),
      active + 1_099,
    ),
  ).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(
      sample({
        inPages: 11,
        outPages: 6,
        swapUsedBytes: 8192,
        monotonicAtMs: active + 1_100,
        observedAtMs: active + 1_100,
      }),
      active + 1_100,
    ),
  ).toBeUndefined();
});

test("used-swap growth is SwapUsedGrew and restarts the quiet window", () => {
  const quiet = new QuietSwapWindow();
  expect(quiet.check(sample({ swapUsedBytes: 0 }), BASE_MS)).toBe(QUIET_SWAP_PENDING);
  const grew = BASE_MS + 100;
  expect(
    quiet.check(sample({ swapUsedBytes: 100, monotonicAtMs: grew, observedAtMs: grew }), grew),
  ).toBe("SwapUsedGrew");
  expect(
    quiet.check(
      sample({ swapUsedBytes: 100, monotonicAtMs: grew + 999, observedAtMs: grew + 999 }),
      grew + 999,
    ),
  ).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(
      sample({ swapUsedBytes: 100, monotonicAtMs: grew + 1_000, observedAtMs: grew + 1_000 }),
      grew + 1_000,
    ),
  ).toBeUndefined();
});

test("an unknown reading mid-window breaks the run and the next valid sample is pending again", () => {
  const quiet = new QuietSwapWindow();
  expect(quiet.check(flat(BASE_MS), BASE_MS)).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(sample({ swapUsedBytes: null, monotonicAtMs: BASE_MS + 100 }), BASE_MS + 100),
  ).toBe("SwapIoUnknown");
  const resumed = BASE_MS + 200;
  expect(quiet.check(flat(resumed), resumed)).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(flat(resumed + QUIET_SWAP_WINDOW_MS), resumed + QUIET_SWAP_WINDOW_MS),
  ).toBeUndefined();
});

test("clear() restarts the window even after the quiet window had fully elapsed", () => {
  const quiet = new QuietSwapWindow();
  expect(quiet.check(flat(BASE_MS), BASE_MS)).toBe(QUIET_SWAP_PENDING);
  expect(
    quiet.check(flat(BASE_MS + QUIET_SWAP_WINDOW_MS), BASE_MS + QUIET_SWAP_WINDOW_MS),
  ).toBeUndefined();
  quiet.clear();
  expect(
    quiet.check(flat(BASE_MS + 2 * QUIET_SWAP_WINDOW_MS), BASE_MS + 2 * QUIET_SWAP_WINDOW_MS),
  ).toBe(QUIET_SWAP_PENDING);
});
