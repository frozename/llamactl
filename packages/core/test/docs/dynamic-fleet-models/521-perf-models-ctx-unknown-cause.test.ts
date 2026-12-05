import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521: perf model-context unknown-cause slice.
describe("#521 perf model-context unknown causes", () => {
  const runnerSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/runner.ts"));
  const sec = flat(sectionBody(/^### Load and prefill metrics for an arm/) ?? "");

  test("source pin: the runner names each /v1/models context-resolution cause", () => {
    for (const needle of [
      "returned no data array",
      "lists no models",
      "and none has id '",
      "has no positive context_length, max_model_len, meta.n_ctx or meta.n_ctx_train",
    ]) {
      expect(runnerSrc, needle).toContain(needle);
    }
  });

  test("source pin: resolveModelCtx still resolves context from the model payload", () => {
    expect(enclosingBody(runnerSrc, "async function resolveModelCtx(")).toContain(
      "ctxFromModelsPayload(await run.client.listModels(), run.opts.model_name)",
    );
  });

  test("doc pin: the prefill section states every unknown-context cause exactly", () => {
    for (const needle of [
      "`model context unknown: /v1/models returned no data array`",
      "`model context unknown: /v1/models lists no models`",
      "`model context unknown: /v1/models lists <n> models and none has id '<model>'`",
      "`model context unknown: the /v1/models entry '<id>' has no positive context_length, max_model_len, meta.n_ctx or meta.n_ctx_train`",
      "`model context unknown`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("doc pin: the prefill section does not cite line-numbered source positions", () => {
    expect(sec).not.toMatch(/\.ts:\d/);
  });
});
