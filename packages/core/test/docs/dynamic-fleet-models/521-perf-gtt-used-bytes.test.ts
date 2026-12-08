import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521: perf GTT usedBytes validity slice. The source pin names the
// exact integer guard; the doc pins keep the shared-counter zero semantics
// distinct from invalid fractional or unsafe byte counts.
describe("#521 perf GTT usedBytes", () => {
  const runnerSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/runner.ts"));
  const readPeakGttBody = enclosingBody(runnerSrc, "async function readPeakGtt(");
  const sec = flat(sectionBody(/^### Host reader failures for an arm/) ?? "");

  test("source pin: readPeakGtt requires a safe integer usedBytes", () => {
    expect(readPeakGttBody).toContain("Number.isSafeInteger(obs.usedBytes)");
  });

  test("doc pins the GTT byte-count domain and measured-zero semantics", () => {
    expect(doc).toContain("### Host reader failures for an arm");
    for (const needle of [
      "not a non-negative safe integer",
      "`peak_gtt_bytes` is never recorded as a fractional or unsafe byte count",
      "a `usedBytes` of 0 is a measured zero and records 0",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("doc drops the old invalid-usedBytes wording", () => {
    expect(sec).not.toContain(
      "an observation with status ok and an invalid `usedBytes` is named with its `usedBytes` value",
    );
  });
});
