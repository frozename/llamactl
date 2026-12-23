import { expect, test } from "bun:test";

import { evidenceWarning as f } from "../../src/routing/credit-evidence-warning.js";
test("exact thresholds", () => {
  const h = 3600000,
    t = 1770000000000;
  for (const [n, s] of [
    [-1, "closed"],
    [0, "closed"],
    [1, "urgent"],
    [h, "urgent"],
    [h + 1, "refresh"],
    [6 * h, "refresh"],
    [6 * h + 1, "fresh"],
  ] as const) {
    expect(f(t, t + 120000 + n, t + 20 * h)).toBe(s);
    expect(f(t, t + 20 * h, t + h + n)).toBe(s);
  }
  expect(f(NaN, t, t)).toBe("closed");
  expect(f(t, Infinity, t + 20 * h)).toBe("closed");
});
