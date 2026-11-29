// #335 batch 94: direct coverage for the runtime-shape guards the CLI uses to
// validate untrusted JSON replies (agent update/rollback, tunnel dispatch).
//
// The guards sit on the wire boundary, so every case here is stated in terms
// of what a JSON reply can actually carry. Class instances (Map, Date) and the
// non-finite numbers (NaN, Infinity) are deliberately left unpinned: accepting
// them is incidental to the current `typeof` implementation, a future
// plain-object hardening may change it, and JSON cannot produce them.
import { describe, expect, test } from "bun:test";

import { hasBoolean, hasNumber, hasString, isRecord } from "../src/runtime-shape.js";

// Object.create(null) is typed any, so it is widened at the boundary.
const nullPrototype: unknown = Object.create(null);

// Any callable value will do; the expression body only exists to keep
// no-empty-function quiet.
const callable: unknown = (): undefined => undefined;

describe("isRecord", () => {
  test("accepts plain records", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(nullPrototype)).toBe(true);
    expect(isRecord(JSON.parse('{"a":1}'))).toBe(true);
  });

  test("rejects null", () => {
    expect(isRecord(null)).toBe(false);
  });

  test("rejects arrays", () => {
    expect(isRecord([])).toBe(false);
    expect(isRecord([1, 2])).toBe(false);
    expect(isRecord(JSON.parse('[{"a":1}]'))).toBe(false);
  });

  test("rejects primitives and functions", () => {
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord("x")).toBe(false);
    expect(isRecord(0)).toBe(false);
    expect(isRecord(true)).toBe(false);
    expect(isRecord(callable)).toBe(false);
  });
});

describe("hasString", () => {
  test("accepts strings including empty", () => {
    expect(hasString({ k: "v" }, "k")).toBe(true);
    expect(hasString({ k: "" }, "k")).toBe(true);
  });

  test("missing key", () => {
    expect(hasString({}, "k")).toBe(false);
  });

  test("non-string value", () => {
    expect(hasString({ k: 1 }, "k")).toBe(false);
    expect(hasString({ k: null }, "k")).toBe(false);
    expect(hasString({ k: undefined }, "k")).toBe(false);
    expect(hasString({ k: new String("v") }, "k")).toBe(false);
  });
});

describe("hasNumber", () => {
  test("accepts finite numbers", () => {
    expect(hasNumber({ n: 0 }, "n")).toBe(true);
    expect(hasNumber({ n: -1.5 }, "n")).toBe(true);
    expect(hasNumber({ n: Number.MAX_SAFE_INTEGER }, "n")).toBe(true);
  });

  test("numeric string is not a number", () => {
    expect(hasNumber({ n: "1" }, "n")).toBe(false);
  });

  test("non-number value", () => {
    expect(hasNumber({ n: 1n }, "n")).toBe(false);
    expect(hasNumber({ n: null }, "n")).toBe(false);
    expect(hasNumber({}, "n")).toBe(false);
  });
});

describe("hasBoolean", () => {
  test("true is a boolean", () => {
    expect(hasBoolean({ b: true }, "b")).toBe(true);
  });

  test("false is a boolean", () => {
    expect(hasBoolean({ b: false }, "b")).toBe(true);
  });

  test("truthy non-boolean", () => {
    expect(hasBoolean({ b: 1 }, "b")).toBe(false);
    expect(hasBoolean({ b: "true" }, "b")).toBe(false);
  });

  test("falsy non-boolean", () => {
    expect(hasBoolean({ b: 0 }, "b")).toBe(false);
    expect(hasBoolean({ b: null }, "b")).toBe(false);
    expect(hasBoolean({}, "b")).toBe(false);
  });
});

// Mirrors agent-update's check on the agent's JSON reply shape: the envelope
// must be a record carrying a boolean ok, a string digest and a number size.
const replyIsWellFormed = (v: unknown): boolean =>
  isRecord(v) && hasBoolean(v, "ok") && hasString(v, "newSha256") && hasNumber(v, "newSize");

test("composed reply guard", () => {
  expect(replyIsWellFormed(JSON.parse('{"ok":true,"newSha256":"a","newSize":1}'))).toBe(true);
  expect(replyIsWellFormed(JSON.parse('{"ok":"true","newSha256":"a","newSize":1}'))).toBe(false);
  expect(replyIsWellFormed(JSON.parse('{"ok":true,"newSize":1}'))).toBe(false);
  expect(replyIsWellFormed(JSON.parse('[{"ok":true}]'))).toBe(false);
});
