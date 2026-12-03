import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521.
describe("#521 eval perf /v1/models list failure", () => {
  const evalPerfSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/eval-perf.ts"));
  const sec = flat(sectionBody(/^### Capturing evidence for an arm/) ?? "");

  test("source pin: runEvalPerf names the list failure while keeping the serving check", () => {
    const body = enclosingBody(evalPerfSrc, "export async function runEvalPerf(");
    for (const needle of [
      "could not list the models served at ",
      "servedModelIds(",
      "is not serving '",
    ]) {
      expect(body, needle).toContain(needle);
    }
  });

  test("doc pin: evidence capture states the list-failure contract", () => {
    expect(sec).toContain(
      "When that `/v1/models` read fails, because the engine is unreachable, answers with an HTTP error or returns a body that is not JSON, it exits 1 with `eval perf: could not list the models served at <url>: <error>` before any suite step runs and without opening the perf store (`runEvalPerf`, `packages/cli/src/commands/eval-perf.ts`).",
    );
  });
});
