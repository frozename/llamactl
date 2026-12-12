import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf token-exact prompt refusal reasons", () => {
  const runnerSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/runner.ts"));
  const buildBody = enclosingBody(runnerSrc, "async function buildTokenExactPrompt(");
  const sec = flat(sectionBody(/^### Load and prefill metrics for an arm/) ?? "");

  test("source pin: token-exact failures name the tokenizer mismatch", () => {
    expect(buildBody).toContain(
      "the tokenizer split a ${String(fillerWords)}-word filler into ${String(first.length)} tokens, fewer than the ${String(tokens)}-token target",
    );
    expect(buildBody).toContain(
      "the first ${String(tokens)} token pieces re-tokenize to ${String(second.length)} tokens",
    );
    expect(buildBody).toContain("const fillerWords = tokens + 16;");
  });

  test("doc pin: load and prefill metrics documents both token-exact failure reasons", () => {
    expect(doc).toContain("### Load and prefill metrics for an arm");
    for (const needle of [
      "`could not build a token-exact prompt: the tokenizer split a <words>-word filler into <n> tokens, fewer than the <target>-token target`",
      "`could not build a token-exact prompt: the first <target> token pieces re-tokenize to <n> tokens`",
      "(`buildTokenExactPrompt`, `packages/eval/src/perf/runner.ts`)",
      "The filler is the target plus 16 words",
    ]) {
      expect(sec, needle).toContain(needle);
    }
    expect(sec).not.toMatch(/\.ts:\d/);
  });
});
