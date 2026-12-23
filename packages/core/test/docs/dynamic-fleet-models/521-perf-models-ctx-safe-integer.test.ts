import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521: perf /v1/models context safe-integer slice.
describe("#521 perf /v1/models context safe integers", () => {
  const runnerSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/runner.ts"));
  const sec = flat(sectionBody(/^### Load and prefill metrics for an arm/) ?? "");

  test("source pin: /v1/models context candidates count only as positive safe integers", () => {
    const body = enclosingBody(runnerSrc, "function ctxFromModelsPayload(");

    expect(body).toContain("Number.isSafeInteger(candidate)");
    expect(body).not.toContain("Number.isFinite(candidate)");
  });

  test("doc pin: the prefill section documents the positive safe-integer rule", () => {
    for (const needle of [
      "A `/v1/models` context field counts only as a positive safe integer",
      "a fractional or unsafe value such as `4096.5`, `1e300` or `2^53` is skipped like a missing field",
      "so the next field in that order is read",
      "(`ctxFromModelsPayload`, `packages/eval/src/perf/runner.ts`)",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("doc pin: the prefill section does not cite line-numbered source positions", () => {
    expect(sec).not.toMatch(/\.ts:\d/);
  });
});
