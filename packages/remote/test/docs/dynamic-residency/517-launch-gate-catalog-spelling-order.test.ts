import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  enclosingBody,
  expectPins,
  flat,
  readOrEmpty,
  REPO,
  sectionBody,
  sectionRe,
} from "./helpers.js";

// Part of #517
// Kills: missing or reworded launch-gate catalog spelling-order sentences in
// docs/dynamic-residency.md, a launch gate whose lexical catalog lookup no
// longer runs before its realpath fallback, or the documented helper surfaces
// disappearing.
describe("#517 launch-gate catalog spelling order", () => {
  test("direct start section documents the launch-gate catalog spelling order", () => {
    const c = flat(sectionBody(sectionRe("direct modelhost start and stop")) ?? "");
    expectPins(c, "direct start spelling-order documentation", [
      "The CLI sandbox and launch gates, the agent launch gates and the profile-switch planner map a rel to its catalog row in one order (#517): the canonical rel under `LLAMA_CPP_MODELS` first, so a builtin row behind a `./`, `//` or interior `..` spelling still wins, then the raw spelling, so a custom row keyed on that form still matches, and the first spelling with a catalog row decides even when that row has no `residencyGroup`.",
      "Only when both lexical spellings miss is the rel looked up by its real path: symlinks are resolved on both the rel under the models root and the root itself, and the path relative to the real models root is looked up, so a directory or file symlink alias of a grouped model still meets `ExclusiveGroupOccupied`.",
      "A real path that escapes the real models root, a dangling symlink or an unset root is a miss, so that launch keeps its lexical lookup.",
      "The CLI uses `evalSandboxLaunchCatalogRel` and `evalSandboxLaunchRealRel` for `llamactl eval run`, `keepAliveCatalogRow` and `keepAliveRealRel` for `llamactl keep-alive start` and the detached worker's recorded group, `benchLaunchRefusal` and `benchLaunchRealRel` for `llamactl bench preset`, `llamactl bench vision`, the post-pull auto-tune and `llamactl candidate test`, and `admitMeasureRealRel` for `llamactl admit measure`, after the manifest label, for both the ModelRun target and the oMLX ModelHost first hosted rel.",
      "The agent's `benchPresetRun`, `benchVisionRun`, `candidateTestRun`, `autotuneAfterPull` and `keepAliveStart` gates use `agentLaunchRealRel` (`packages/remote/src/router.ts`), and the profile-switch planner's `catalogResidencyGroupOf` uses `profileRealRel` (`packages/remote/src/residency/coordinator.ts`).",
      "The eval matrix gate `launchGateRefusal` (`packages/eval/src/matrix/launch-gate.ts`) matches the `gguf_path` lexically under the models root and then by real path (`realRelUnder`) before it falls back to `ModelSpec.name`.",
    ]);
  });

  test("documented helpers exist and consult the real path after the lexical spellings", () => {
    const evalSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/eval.ts"));
    expectPins(evalSrc, "eval.ts launch helpers", [
      "function evalSandboxLaunchCatalogRel(",
      "function evalSandboxLaunchRealRel(",
    ]);

    const keepAliveSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/keepAlive.ts"));
    expectPins(keepAliveSrc, "keepAlive.ts launch helpers", [
      "function keepAliveCatalogRow(",
      "function keepAliveRealRel(",
    ]);

    const benchSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/bench.ts"));
    expectPins(benchSrc, "bench.ts launch helpers", [
      "export function benchLaunchRefusal(",
      "function benchLaunchRealRel(",
    ]);

    const admitMeasureSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/admit-measure.ts"));
    expectPins(admitMeasureSrc, "admit-measure.ts launch helpers", [
      "function admitMeasureRealRel(",
    ]);

    const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
    expectPins(routerSrc, "router.ts launch helpers", ["function agentLaunchRealRel("]);

    const coordinatorSrc = readOrEmpty(join(REPO, "packages/remote/src/residency/coordinator.ts"));
    expectPins(coordinatorSrc, "coordinator.ts launch helpers", [
      "export function catalogResidencyGroupOf(",
      "function profileRealRel(",
    ]);

    const matrixLaunchGateSrc = readOrEmpty(join(REPO, "packages/eval/src/matrix/launch-gate.ts"));
    expectPins(matrixLaunchGateSrc, "matrix launch-gate.ts helpers", ["function realRelUnder("]);

    // `lexicalCall` (default `catalog.findByRel(`) names the first lexical
    // catalog lookup; `realRelCall` must come after it.
    const orderingCases: {
      body: string;
      label: string;
      lexicalCall?: string;
      realRelCall: string;
    }[] = [
      {
        body: enclosingBody(evalSrc, "function evalSandboxLaunchCatalogRel("),
        label: "evalSandboxLaunchCatalogRel",
        realRelCall: "evalSandboxLaunchRealRel(",
      },
      {
        body: enclosingBody(keepAliveSrc, "function keepAliveCatalogRow("),
        label: "keepAliveCatalogRow",
        realRelCall: "keepAliveRealRel(",
      },
      {
        body: enclosingBody(benchSrc, "export function benchLaunchRefusal("),
        label: "benchLaunchRefusal",
        realRelCall: "benchLaunchRealRel(",
      },
      {
        body: enclosingBody(coordinatorSrc, "export function catalogResidencyGroupOf("),
        label: "catalogResidencyGroupOf",
        realRelCall: "profileRealRel(",
      },
      {
        body: enclosingBody(routerSrc, "function keepAliveStartRefusal("),
        label: "keepAliveStartRefusal",
        realRelCall: "agentLaunchRealRel(",
      },
      {
        body: enclosingBody(routerSrc, "function benchLaunchRefusal("),
        label: "router benchLaunchRefusal",
        realRelCall: "agentLaunchRealRel(",
      },
      {
        body: enclosingBody(admitMeasureSrc, "function resolveResidencyGroup("),
        label: "resolveResidencyGroup",
        lexicalCall: "catalog.findByRel(candidate)",
        realRelCall: "catalog.findByRel(realRel)",
      },
      {
        body: enclosingBody(matrixLaunchGateSrc, "export function launchGateRefusal("),
        label: "launchGateRefusal",
        lexicalCall: "catalog.findByRel(rel)",
        realRelCall: "realRelUnder(",
      },
    ];

    for (const { body, label, lexicalCall = "catalog.findByRel(", realRelCall } of orderingCases) {
      expect(body, `${label} body`).not.toBe("");
      const firstFindByRelAt = body.indexOf("catalog.findByRel(");
      const lexicalAt = body.indexOf(lexicalCall);
      const realRelAt = body.indexOf(realRelCall);
      expect(firstFindByRelAt, `${label} calls catalog.findByRel`).toBeGreaterThanOrEqual(0);
      expect(lexicalAt, `${label} calls ${lexicalCall}`).toBeGreaterThanOrEqual(0);
      expect(lexicalAt, `${label} looks up ${lexicalCall} before any other spelling`).toBe(
        firstFindByRelAt,
      );
      expect(realRelAt, `${label} calls ${realRelCall}`).toBeGreaterThanOrEqual(0);
      expect(realRelAt, `${label} checks lexical spellings first`).toBeGreaterThan(lexicalAt);
      // The first lexical spelling with a catalog row decides even when that
      // row has no residencyGroup: no lexical-loop early-return condition may
      // test residencyGroup.
      const lexicalSegment = body.slice(lexicalAt, realRelAt);
      expect(lexicalSegment, `${label} lexical early return ignores residencyGroup`).not.toMatch(
        /\bif \([^)]*residencyGroup/,
      );
    }
  });
});
