import { describe, expect, test } from "bun:test";

import { isHandoffTargetClear } from "../src/proxy/handoff-targets.js";

describe("isHandoffTargetClear", () => {
  test("an empty handoffs list is clear", () => {
    expect(isHandoffTargetClear({ handoffs: [] }, "seat-a")).toBe(true);
  });

  test("a row targeting another seat is clear", () => {
    expect(
      isHandoffTargetClear(
        { handoffs: [{ to_agent: "seat-b", redirected_to: "seat-c" }] },
        "seat-a",
      ),
    ).toBe(true);
  });

  test("redirected_to equal to the seat is not clear with a different to_agent", () => {
    expect(
      isHandoffTargetClear(
        { handoffs: [{ to_agent: "seat-b", redirected_to: "seat-a" }] },
        "seat-a",
      ),
    ).toBe(false);
  });

  test("to_agent equal to the seat is not clear regardless of status", () => {
    for (const status of ["running", "completed"]) {
      expect(isHandoffTargetClear({ handoffs: [{ to_agent: "seat-a", status }] }, "seat-a")).toBe(
        false,
      );
    }
  });

  test("a non-string redirected_to is not clear", () => {
    for (const redirectedTo of [0, true, {}, []]) {
      expect(
        isHandoffTargetClear(
          { handoffs: [{ to_agent: "seat-b", redirected_to: redirectedTo }] },
          "seat-a",
        ),
      ).toBe(false);
    }
  });

  test("a malformed row is not clear", () => {
    for (const row of [null, "seat-b", {}, { to_agent: 3 }]) {
      expect(isHandoffTargetClear({ handoffs: [row] }, "seat-a")).toBe(false);
    }
  });

  test("a missing or malformed handoffs array is not clear", () => {
    for (const body of [{}, { handoffs: null }, { handoffs: {} }, null, "handoffs"]) {
      expect(isHandoffTargetClear(body, "seat-a")).toBe(false);
    }
  });
});
