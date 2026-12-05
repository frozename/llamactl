import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf decode-rate reasons", () => {
  const normaliseSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/normalise.ts"));
  const body = enclosingBody(normaliseSrc, "export function normaliseDecodeTps(");
  const evidence = flat(sectionBody(/^### Capturing evidence for an arm/) ?? "");

  test("S1 source pin: decode-rate reasons stay inside normaliseDecodeTps", () => {
    expect(body).toContain("; a decode rate must be a positive number");
    expect(body).toContain("; deriving a decode rate needs both to be positive numbers");
    expect(body).toContain("engine reports no decode rate");
  });

  test("D1 doc pin: capturing evidence documents decode-rate reasons", () => {
    expect(evidence).toContain(
      "`decode_tps` is read by `normaliseDecodeTps` (`packages/eval/src/perf/normalise.ts`) from",
    );
    expect(evidence).toContain(
      "`engine reported <field> <value>; a decode rate must be a positive number`",
    );
    expect(evidence).toContain(
      "`engine reported usage.gufo.decode_ms <ms> and usage.completion_tokens <tokens>; deriving a decode rate needs both to be positive numbers`",
    );
    expect(evidence).toContain("`engine reports no decode rate`");
  });
});
