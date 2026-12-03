import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521: eval perf --launch context-size slice. Source pins run before
// doc pins so a source mutant surfaces its own needle; the export, eval perf
// call site, unavailable reason, refusal and doc sentences are all absent at
// base, so each case fails by assertion.
describe("#521 eval perf launch ctx", () => {
  const runnerSrc = readOrEmpty(join(REPO, "packages/eval/src/matrix/runner.ts"));
  const evalPerfSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/eval-perf.ts"));
  const launchSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/eval-perf-launch.ts"));
  const measured = flat(sectionBody(/^### Measured load with --launch/) ?? "");
  const load = flat(sectionBody(/^### Load and prefill metrics for an arm/) ?? "");

  const ctxUnavailable =
    "--launch flags declare no positive --ctx-size/-c; the launched llama-server picks its context size itself";
  const ctxRefusal =
    "--ctx cannot be combined with --launch; the launched engine's context size comes from --ctx-size/-c in --flags";

  // Kills: keeping the matrix launch-ctx parser private to the matrix runner.
  test("source exports lastCtxSize from the matrix runner", () => {
    expect(runnerSrc).toContain("export function lastCtxSize(");
  });

  // Kills: launch provenance continuing to use the absent --ctx input instead
  // of the context size declared by the launched flags.
  test("source uses lastCtxSize in eval perf launch provenance", () => {
    expect(enclosingBody(evalPerfSrc, "function provenanceRunInput(")).toContain("lastCtxSize(");
  });

  // Kills: a launch run with no ctx flag keeping the externally supplied ctx
  // reason even though eval perf launched the engine itself.
  test("source names the launch-flags ctx unavailable reason", () => {
    expect(evalPerfSrc).toContain(ctxUnavailable);
  });

  // Kills: validateLaunch accepting a contradictory independent --ctx input.
  test("source refuses --ctx inside launch validation", () => {
    expect(enclosingBody(launchSrc, "export function validateLaunch(")).toContain(ctxRefusal);
  });

  // Kills: rewording or dropping the launch ctx reason, refusal or parser
  // citation in the measured-load subsection.
  test("doc pins the measured-load ctx contract", () => {
    expect(doc).toContain("### Measured load with --launch");
    for (const needle of [
      ctxUnavailable,
      ctxRefusal,
      "`lastCtxSize`, `packages/eval/src/matrix/runner.ts`",
    ]) {
      expect(measured, needle).toContain(needle);
    }
  });

  // Kills: the prefill section keeping --ctx as the eval perf context source
  // for a launched engine.
  test("doc pins launch flags as the suite ctx source with --launch", () => {
    expect(load).toContain(
      "With `--launch`, the suite `ctx` is the launch flags' context size instead of `--ctx`",
    );
  });
});
