import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf derived token-count reasons", () => {
  const normaliseSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/normalise.ts"));
  const evidence = flat(sectionBody(/^### Capturing evidence for an arm/) ?? "");

  test("S1 source pin: normaliseDecodeTps names a non-integer completion token count", () => {
    expect(enclosingBody(normaliseSrc, "export function normaliseDecodeTps(")).toContain(
      "; deriving a decode rate needs a positive integer completion token count",
    );
  });

  test("S2 source pin: normalisePrefillTps names a non-integer prompt token count", () => {
    expect(enclosingBody(normaliseSrc, "export function normalisePrefillTps(")).toContain(
      "; deriving a prefill rate needs a positive integer prompt token count",
    );
  });

  test("S3 source pin: fallbackPrefill names a non-integer prompt token count", () => {
    expect(enclosingBody(normaliseSrc, "function fallbackPrefill(")).toContain(
      "prompt tokens; deriving a prefill rate needs a positive integer prompt token count",
    );
  });

  test("D1 doc pin: capturing evidence documents the decode token-count reason", () => {
    expect(evidence).toContain(
      "`engine reported usage.completion_tokens <tokens>; deriving a decode rate needs a positive integer completion token count`",
    );
  });

  test("D2 doc pin: capturing evidence documents the prefill token-count reason", () => {
    expect(evidence).toContain(
      "`engine reported usage.prompt_tokens <tokens>; deriving a prefill rate needs a positive integer prompt token count`",
    );
  });

  test("D3 doc pin: capturing evidence documents the TTFT fallback token-count reason", () => {
    expect(evidence).toContain(
      "`time to first token <ms> ms for <tokens> prompt tokens; deriving a prefill rate needs a positive integer prompt token count`",
    );
  });
});
