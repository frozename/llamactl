import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521: a warm relaunch after a failed cold boot is not a warm-load
// measurement. Source pins run before doc pins so a source mutant surfaces
// its own needle.
describe("#521 perf warm after failed cold", () => {
  const runnerSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/runner.ts"));
  const sec = flat(sectionBody(/^### Load and prefill metrics for an arm/) ?? "");

  test("S1 source pin: warm-load contamination reason (kills: rewording the cold-contamination reason)", () => {
    expect(runnerSrc).toContain("is not a warm load: the cold load before it failed: ");
  });

  test("S2 source pin: the cold failure is passed to the warm load call (kills: dropping the cold result when invoking the warm hook)", () => {
    const phaseBody = enclosingBody(runnerSrc, "async function runLoadPhase(");

    expect(phaseBody).toContain('runLoadHook(run, "warm", "load_warm_ms",');
    expect(phaseBody).toMatch(/runLoadHook\(run, "warm", "load_warm_ms",[^)]*\bcold\w*/);
  });

  test("D1 doc pin: load metrics document warm-after-failed-cold semantics (kills: omitting the operator-facing failure contract)", () => {
    for (const needle of [
      "When the cold hook throws, `beforeWarm` and the warm hook still run, so the engine can serve the rest of the suite",
      "`load_warm_ms is not a warm load: the cold load before it failed: <message>`",
      "(`runLoadPhase`, `packages/eval/src/perf/runner.ts`)",
      "A warm hook or `beforeWarm` that throws itself still records `load_warm_ms failed: <message>`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });
});
