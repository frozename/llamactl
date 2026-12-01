import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf /v1/models failure reason", () => {
  const runnerSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/runner.ts"));
  const resolveBody = enclosingBody(runnerSrc, "async function resolveModelCtx(");
  const prefillBody = enclosingBody(runnerSrc, "async function runPrefillSize(");
  const sec = flat(sectionBody(/^### Load and prefill metrics for an arm/) ?? "");

  test("source pin: resolveModelCtx names a failed /v1/models read", () => {
    expect(resolveBody).toContain(
      "ctxFromModelsPayload(await run.client.listModels(), run.opts.model_name)",
    );
    expect(resolveBody).toContain("model context unknown: /v1/models failed: ${");
    expect(resolveBody).not.toMatch(/catch\s*\{\s*return null;?\s*\}/);
  });

  test("source pin: the plain unknown-context reason stays before tokenization", () => {
    expect(prefillBody).toContain('"model context unknown"');
    const unknownAt = prefillBody.indexOf('"model context unknown"');
    const tokenizeAt = prefillBody.indexOf("await buildTokenExactPrompt(");
    expect(unknownAt).toBeGreaterThanOrEqual(0);
    expect(tokenizeAt).toBeGreaterThanOrEqual(0);
    expect(unknownAt).toBeLessThan(tokenizeAt);
  });

  test("doc pin: load and prefill metrics documents the /v1/models failure reason", () => {
    for (const needle of [
      "When the `/v1/models` request itself fails",
      "`model context unknown: /v1/models failed: <message>`",
      "for example `model context unknown: /v1/models failed: listModels HTTP 503: <body>`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("doc pin: a scheduled suite prefill reason still wins", () => {
    expect(sec).toContain("the prefill reason from a scheduled suite still wins");
  });

  test("doc pin: the plain unknown-context reason stays documented without line references", () => {
    expect(sec).toContain("`model context unknown`");
    expect(sec).not.toMatch(/\.ts:\d/);
  });
});
