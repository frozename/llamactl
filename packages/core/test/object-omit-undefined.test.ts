// packages/core/test/object-omit-undefined.test.ts
// Issue #335 — pins omitUndefined, the helper every `...(v !== undefined ? {} : {})`
// collapse in core/cli goes through: undefined entries dropped, every other value
// (null, 0, "", false, NaN included) kept, own enumerable string keys only, input
// key order preserved, plain Object.prototype result, and a shallow copy that never
// touches the input.
import { describe, expect, test } from "bun:test";

import { omitUndefined } from "../src/object.js";

/** Shape of the upstream-route spread in `openaiProxy`. */
type RouteSpread = {
  certificate?: string | undefined;
  tlsServerName?: string | undefined;
  token?: string | undefined;
};

/** Every non-undefined falsy value plus one undefined entry. */
type FalsyHolder = {
  nul: string | null;
  zero: number;
  blank: string;
  no: boolean;
  notANumber: number;
  missing: string | undefined;
};

/** Keys deliberately out of alphabetical order. */
type OrderedHolder = {
  zulu: string;
  alpha: string | undefined;
  mike: string;
};

type DeepValue = { touch: string };
type NestedHolder = { deep: DeepValue };

type PlainRecord = Record<string, unknown>;

const KEPT_KEY = "kept";
const INHERITED_KEY = "inherited";
const HIDDEN_KEY = "hidden";
const SYMBOL_KEY = Symbol("symbol");

/** Own enumerable string key plus an inherited, a hidden and a symbol key. */
function recordWithForeignKeys(): PlainRecord {
  const proto: PlainRecord = { [INHERITED_KEY]: "from-prototype" };
  const own = Object.create(proto) as PlainRecord;
  own[KEPT_KEY] = "kept-value";
  Object.defineProperty(own, HIDDEN_KEY, { value: "hidden-value", enumerable: false });
  Object.defineProperty(own, SYMBOL_KEY, { value: "symbol-value", enumerable: true });
  return own;
}

describe("omitUndefined", () => {
  test("drops entries whose value is undefined", () => {
    const input: RouteSpread = { certificate: "pem", tlsServerName: undefined, token: "tok" };
    const out = omitUndefined(input);

    expect(out).toStrictEqual({ certificate: "pem", token: "tok" });
    expect(Object.keys(out)).toStrictEqual(["certificate", "token"]);
    expect(Object.hasOwn(out, "tlsServerName")).toBe(false);
    expect(out.certificate).toBe("pem");
    expect(out.token).toBe("tok");
  });

  test("keeps every falsy value that is not undefined", () => {
    const input: FalsyHolder = {
      nul: null,
      zero: 0,
      blank: "",
      no: false,
      notANumber: NaN,
      missing: undefined,
    };
    const out = omitUndefined(input);

    expect(Object.keys(out)).toStrictEqual(["nul", "zero", "blank", "no", "notANumber"]);
    expect(out.nul).toBeNull();
    expect(out.zero).toBe(0);
    expect(out.blank).toBe("");
    expect(out.no).toBe(false);
    expect(out.notANumber).toBeNaN();
  });

  test("keeps the input's own key order", () => {
    const input: OrderedHolder = { zulu: "z", alpha: undefined, mike: "m" };
    const out = omitUndefined(input);

    expect(Object.keys(out)).toStrictEqual(["zulu", "mike"]);
    expect(Object.getOwnPropertyNames(out)).toStrictEqual(["zulu", "mike"]);
  });

  test("copies the object without copying its values", () => {
    const nested: DeepValue = { touch: "once" };
    const input: NestedHolder = { deep: nested };
    const out = omitUndefined(input);
    const widened: PlainRecord = out;

    expect(out).not.toBe(input);
    expect(out.deep).toBe(nested);

    widened["added"] = "only-on-the-copy";
    expect(Object.hasOwn(out, "added")).toBe(true);
    expect(Object.hasOwn(input, "added")).toBe(false);
    expect(input.deep.touch).toBe("once");
    expect(out.deep?.touch).toBe("once");
  });

  test("reads own enumerable string keys only", () => {
    const out = omitUndefined(recordWithForeignKeys());

    expect(Object.keys(out)).toStrictEqual([KEPT_KEY]);
    expect(out[KEPT_KEY]).toBe("kept-value");
    expect(Object.hasOwn(out, INHERITED_KEY)).toBe(false);
    expect(Object.hasOwn(out, HIDDEN_KEY)).toBe(false);
    expect(Object.getOwnPropertySymbols(out)).toStrictEqual([]);
  });

  test("returns a plain object", () => {
    const out = omitUndefined({ kept: 1, dropped: undefined });

    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out instanceof Object).toBe(true);
    expect(out).toStrictEqual({ kept: 1 });
  });

  test("returns an empty object when every value is undefined", () => {
    const input: RouteSpread = {
      certificate: undefined,
      tlsServerName: undefined,
      token: undefined,
    };
    const out = omitUndefined(input);

    expect(out).toStrictEqual({});
    expect(Object.keys(out)).toStrictEqual([]);
    expect(Object.getOwnPropertyNames(out)).toStrictEqual([]);
    expect(out).not.toBe(input);
  });

  test("returns an empty object for an empty input", () => {
    const out = omitUndefined({});

    expect(out).toStrictEqual({});
    expect(Object.keys(out)).toStrictEqual([]);
  });
});
