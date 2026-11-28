// Issue frozename/llamactl#335 — pins the redactDeep edge rules directly:
// empty values under secret keys, non-string masking, whole-node
// replacement vs recursion, key-name matching, Bearer/URL userinfo
// handling, non-record values, and the copy-on-write guarantee.

import { describe, expect, test } from "bun:test";

import { redactDeep } from "../../src/console/redact.js";

describe("redactDeep (#335)", () => {
  test("empty values under secret keys are kept", () => {
    const out = redactDeep({ apiKey: "", token: null, password: undefined });
    expect(out).toEqual({ apiKey: "", token: null, password: undefined });
    expect("password" in out).toBe(true);
  });

  test("non-empty non-string values under secret keys are masked", () => {
    const out: unknown = redactDeep({ secret: 0, token: false, apiKey: 42 });
    expect(out).toEqual({ secret: "[redacted]", token: "[redacted]", apiKey: "[redacted]" });
  });

  test("a secret-named container is replaced whole; a plain one is walked", () => {
    const replaced: unknown = redactDeep({ tokenSet: { a: "x" }, keys: ["k1"] });
    expect(replaced).toEqual({ tokenSet: "[redacted]", keys: "[redacted]" });

    expect(redactDeep({ credentials: { user: "u", apiKey: "k" } })).toEqual({
      credentials: { user: "u", apiKey: "[redacted]" },
    });
  });

  test("key matching ignores case and matches substrings", () => {
    expect(
      redactDeep({
        PASSWORD: "p",
        Authorization_Token: "t",
        monkey: "m",
        SecretRef: "s",
        name: "n",
      }),
    ).toEqual({
      PASSWORD: "[redacted]",
      Authorization_Token: "[redacted]",
      monkey: "[redacted]",
      SecretRef: "[redacted]",
      name: "n",
    });
  });

  test("Bearer tokens in plain strings are masked, bare Bearer is kept", () => {
    expect(redactDeep("bearer abc def")).toBe("Bearer [redacted] def");
    expect(redactDeep("x Bearer a and BEARER b")).toBe("x Bearer [redacted] and Bearer [redacted]");
    expect(redactDeep("Bearer")).toBe("Bearer");
  });

  test("URL userinfo is stripped, emails and query @ are kept", () => {
    expect(redactDeep("https://u:p@h/x and ssh://git@host/r")).toBe("https://h/x and ssh://host/r");
    expect(redactDeep("ops@example.com")).toBe("ops@example.com");
    expect(redactDeep("https://h/x?q=a@b")).toBe("https://h/x?q=a@b");
  });

  test("values that are not records keep their shape", () => {
    expect(redactDeep("Bearer t")).toBe("Bearer [redacted]");
    expect(redactDeep(["Bearer t", 7, true, null])).toEqual(["Bearer [redacted]", 7, true, null]);
    expect(redactDeep(5)).toBe(5);
    expect(redactDeep(null)).toBeNull();
    expect(redactDeep({ server: { port: 8080, enabled: false } })).toEqual({
      server: { port: 8080, enabled: false },
    });
  });

  test("the input is not mutated in place", () => {
    const input = { nested: { token: "t" }, note: "Bearer abc", url: "https://u:p@h/x" };
    const before = structuredClone(input);
    const out = redactDeep(input);
    expect(input).toEqual(before);
    expect(out).not.toBe(input);
    expect(out.nested).not.toBe(input.nested);
    expect(out).toEqual({
      nested: { token: "[redacted]" },
      note: "Bearer [redacted]",
      url: "https://h/x",
    });
  });

  test("certificate values pass through as plain non-secret values", () => {
    expect(redactDeep({ certificate: "PEM", certificateFingerprint: "sha256:ab" })).toEqual({
      certificate: "PEM",
      certificateFingerprint: "sha256:ab",
    });
  });
});
