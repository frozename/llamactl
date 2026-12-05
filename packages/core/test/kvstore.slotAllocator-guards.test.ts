import { expect, test } from "bun:test";

import { SlotAllocator } from "../src/kvstore/index.js";

test("constructor rejects non-positive and non-integer maxSlots", () => {
  const rejected = [0, -1, 1.5, 2.5, NaN, Infinity, -Infinity];
  for (const maxSlots of rejected) {
    expect(() => new SlotAllocator(maxSlots)).toThrow(/maxSlots must be >= 1/);
  }
});

test("accepts the smallest valid maxSlots of 1", () => {
  const allocator = new SlotAllocator(1);
  expect(allocator.inUse()).toEqual([]);
});

test("defaults to single-slot mode when maxSlots is omitted", () => {
  const allocator = new SlotAllocator();
  const first = allocator.acquire();
  expect(first?.slotId).toBe(0);
  expect(allocator.inUse()).toEqual([0]);
  expect(allocator.acquire()).toBeNull();
  first?.release();
  expect(allocator.inUse()).toEqual([]);
});

test("stale single-slot release does not free a newer holder", () => {
  const allocator = new SlotAllocator(1);
  const stale = allocator.acquire();
  stale?.release();

  const holder = allocator.acquire();
  expect(holder?.slotId).toBe(0);

  stale?.release();
  expect(allocator.inUse()).toEqual([0]);
  expect(allocator.acquire()).toBeNull();

  holder?.release();
  expect(allocator.inUse()).toEqual([]);
});

test("stale multi-slot release does not free a newer holder", () => {
  const allocator = new SlotAllocator(2);
  const stale = allocator.acquire();
  expect(stale?.slotId).toBe(0);
  const other = allocator.acquire();
  expect(other?.slotId).toBe(1);
  stale?.release();

  const holder = allocator.acquire();
  expect(holder?.slotId).toBe(0);

  stale?.release();
  expect(allocator.inUse()).toEqual([0, 1]);
  expect(allocator.acquire()).toBeNull();

  holder?.release();
  other?.release();
  expect(allocator.inUse()).toEqual([]);
  const next = allocator.acquire();
  expect(next?.slotId).toBe(0);
  next?.release();
});

test("inUse reports busy slots in ascending order after reorder churn", () => {
  const allocator = new SlotAllocator(3);
  const a = allocator.acquire();
  const b = allocator.acquire();
  const c = allocator.acquire();
  expect(a?.slotId).toBe(0);
  expect(b?.slotId).toBe(1);
  expect(c?.slotId).toBe(2);

  a?.release();
  b?.release();
  expect(allocator.inUse()).toEqual([2]);

  const readded1 = allocator.acquire();
  const readded2 = allocator.acquire();
  expect(readded1?.slotId).toBe(0);
  expect(readded2?.slotId).toBe(1);
  expect(allocator.inUse()).toEqual([0, 1, 2]);
});
