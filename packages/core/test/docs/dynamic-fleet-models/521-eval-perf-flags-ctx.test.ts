import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521: eval perf --flags context-size slice. Source pins run before
// doc pins so a source mutant surfaces its own needle; the parser, call site
// and doc subsection are absent at base, so each case fails by assertion.
describe("#521 eval perf flags ctx", () => {
  const src = readOrEmpty(join(REPO, "packages/cli/src/commands/eval-perf.ts"));
  const flagsBody = enclosingBody(src, "function flagsCtx(");
  const resolveBody = enclosingBody(src, "function resolveRunInput(");
  const sec = flat(sectionBody(/^### Context size declared in --flags/) ?? "");
  const load = flat(sectionBody(/^### Load and prefill metrics for an arm/) ?? "");

  test("source declares flagsCtx", () => {
    expect(src).toContain("function flagsCtx(");
  });

  test("source flagsCtx uses lastCtxSize", () => {
    expect(flagsBody).toContain("lastCtxSize(");
  });

  test("source flagsCtx names the disagreement refusal", () => {
    expect(flagsBody).toContain("disagrees with the context size");
  });

  test("source flagsCtx restricts parsing to llamacpp and gufo", () => {
    expect(flagsBody).toContain('engine !== "llamacpp" && engine !== "gufo"');
  });

  test("source flagsCtx accounts for launch", () => {
    expect(flagsBody).toContain("launch");
  });

  test("source resolveRunInput calls flagsCtx", () => {
    expect(resolveBody).toContain("flagsCtx(");
  });

  test("doc has a Context size declared in --flags section", () => {
    expect(sec).not.toBe("");
  });

  test("doc pins non-launch flags ctx to llamacpp and gufo only", () => {
    expect(sec).toContain(
      "Without `--launch`, `eval perf` reads a context size from `--flags` for the `llamacpp` and `gufo` engines only",
    );
  });

  test("doc pins the last context flag occurrence rule", () => {
    expect(sec).toContain("the last `--ctx-size N`, `--ctx-size=N` or `-c N`");
  });

  test("doc pins the exact disagreement refusal", () => {
    expect(sec).toContain(
      "`--ctx <n> disagrees with the context size <m> that --flags declares (--ctx-size/-c); pass one context size`",
    );
  });

  test("doc pins the refusal before engine contact", () => {
    expect(sec).toContain("before the engine is contacted");
  });

  test("doc pins flags ctx as provenance and suite context without --ctx", () => {
    expect(sec).toContain(
      "Without `--ctx`, that declared size fills provenance `ctx` and is the suite's model context",
    );
  });

  test("doc pins omlx and kapitsa flags as unparsed", () => {
    expect(sec).toContain("`omlx` and `kapitsa` flags are never parsed for a context size");
  });

  test("doc cites flagsCtx and resolveRunInput", () => {
    expect(sec).toContain(
      "(`flagsCtx` and `resolveRunInput`, `packages/cli/src/commands/eval-perf.ts`)",
    );
  });

  test("doc pins flags ctx as the suite ctx source in the load section", () => {
    expect(load).toContain(
      "Without `--launch` and without `--ctx`, a `llamacpp` or `gufo` run takes the suite `ctx` from the context size `--flags` declares (see Context size declared in --flags).",
    );
  });
});
