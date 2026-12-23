// Part of #522: concurrency empty-stream evidence

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const C = flat(sectionBody(/^### Concurrency slots for c2 and c4/) ?? "");

describe("#522 concurrency empty-stream evidence", () => {
  test("S1 source pin: runConcurrencyLevel refuses empty streams", () => {
    const body = enclosingBody(
      readOrEmpty(join(REPO, "packages/eval/src/perf/runner.ts")),
      "async function runConcurrencyLevel(",
    );

    for (const needle of [
      "concurrent streams produced no completion tokens",
      "Number.isFinite(stream.completionTokens) && stream.completionTokens > 0",
      "no measurable throughput",
    ]) {
      expect(body, needle).toContain(needle);
    }
  });

  test("S2 source pin: readEventStream counts deltas when usage is absent", () => {
    const src = readOrEmpty(join(REPO, "packages/eval/src/perf/client.ts"));
    const body = enclosingBody(src, "async function readEventStream(");

    for (const needle of [
      'wholeCount(usage?.["completion_tokens"]) ?? acc.deltaCount',
      "completionTokens: 0",
    ]) {
      expect(body, needle).toContain(needle);
    }
    expect(src, "function wholeCount(").toContain("function wholeCount(");
  });

  test("S3 path pin: empty-stream regression coverage exists", () => {
    const src = readOrEmpty(
      join(REPO, "packages/eval/test/perf/runner-concurrency-empty-stream.test.ts"),
    );

    for (const needle of [
      "1 of 2 concurrent streams produced no completion tokens",
      "no measurable throughput",
      "counts its content deltas",
      "body-less",
    ]) {
      expect(src, needle).toContain(needle);
    }
  });

  test("D1 doc pin: concurrency slots document empty-stream unavailability", () => {
    for (const needle of [
      "`<empty> of <level> concurrent streams produced no completion tokens`",
      "the whole level is recorded `unavailable`",
      "zero or non-finite completion tokens",
      "a broken serving path, not slow throughput",
      "in a c1, c2 or c4 burst",
      "The other levels and the decode metrics are still recorded.",
      "`runConcurrencyLevel`",
      "`packages/eval/src/perf/runner.ts`",
    ]) {
      expect(C, needle).toContain(needle);
    }
  });

  test("D2 doc pin: concurrency slots document completion-token fallback", () => {
    for (const needle of [
      "`usage.completion_tokens`",
      "count of content deltas",
      "when the engine sends no usage",
      "no `completion_tokens` in it that is a non-negative safe integer",
      "a fractional, negative, non-finite or too-large count is ignored",
      "0 for a response with no body",
      "`readEventStream`",
      "`packages/eval/src/perf/client.ts`",
    ]) {
      expect(C, needle).toContain(needle);
    }
  });

  test("D3 doc pin: concurrency slots document throughput and regression evidence", () => {
    for (const needle of [
      "`no measurable throughput`",
      "`packages/eval/test/perf/runner-concurrency-empty-stream.test.ts`",
      "`packages/eval/test/perf/client-stream-completion-count.test.ts`",
    ]) {
      expect(C, needle).toContain(needle);
    }
  });
});
