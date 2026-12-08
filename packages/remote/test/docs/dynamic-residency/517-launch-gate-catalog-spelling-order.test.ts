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

  test("every lexical candidate pair puts the canonical spelling before the raw one", () => {
    const evalSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/eval.ts"));
    const keepAliveSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/keepAlive.ts"));
    const benchSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/bench.ts"));
    const admitMeasureSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/admit-measure.ts"));
    const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
    const coordinatorSrc = readOrEmpty(join(REPO, "packages/remote/src/residency/coordinator.ts"));

    // `canonicalDecl` binds the canonical spelling; `pair` is the candidates
    // literal, which must list that canonical variable before the raw one.
    const pairCases: { canonicalDecl: string; label: string; pair: string; body: string }[] = [
      {
        body: enclosingBody(evalSrc, "function evalSandboxLaunchCatalogRel("),
        canonicalDecl: "const canon = evalSandboxLaunchRel(model);",
        label: "evalSandboxLaunchCatalogRel",
        pair: "canon === model ? [model] : [canon, model]",
      },
      {
        body: enclosingBody(keepAliveSrc, "function keepAliveCatalogRow("),
        canonicalDecl: "const gateRel = keepAliveGateRel(rel);",
        label: "keepAliveCatalogRow",
        pair: "gateRel === rel ? [rel] : [gateRel, rel]",
      },
      {
        body: enclosingBody(benchSrc, "export function benchLaunchRefusal("),
        canonicalDecl: "const gateRel = benchLaunchGateRel(rel);",
        label: "CLI benchLaunchRefusal",
        pair: "gateRel === rel ? [rel] : [gateRel, rel]",
      },
      {
        body: enclosingBody(admitMeasureSrc, "function admitMeasureResidencyRels("),
        canonicalDecl: "const gateRel = admitMeasureGateRel(modelRel, modelsDir);",
        label: "admitMeasureResidencyRels",
        pair: "gateRel === modelRel ? [modelRel] : [gateRel, modelRel]",
      },
      {
        body: enclosingBody(routerSrc, "function directStartGroupRels("),
        canonicalDecl: "const gateRel = agentBenchGateRel(rel);",
        label: "directStartGroupRels",
        pair: "gateRel === rel ? [rel] : [gateRel, rel]",
      },
      {
        body: enclosingBody(routerSrc, "function keepAliveStartRefusal("),
        canonicalDecl: "const gateRel = agentBenchGateRel(rel);",
        label: "keepAliveStartRefusal",
        pair: "gateRel === rel ? [rel] : [gateRel, rel]",
      },
      {
        body: enclosingBody(routerSrc, "function benchLaunchRefusal("),
        canonicalDecl: "const gateRel = agentBenchGateRel(rel);",
        label: "router benchLaunchRefusal",
        pair: "gateRel === rel ? [rel] : [gateRel, rel]",
      },
      {
        body: enclosingBody(coordinatorSrc, "function profileGroupRels("),
        canonicalDecl: "const canon = relative(resolve(root), resolve(join(root, rel)));",
        label: "profileGroupRels",
        pair: "canon === rel ? [rel] : [canon, rel]",
      },
    ];
    for (const { body, canonicalDecl, label, pair } of pairCases) {
      expect(body, `${label} body`).not.toBe("");
      const declAt = body.indexOf(canonicalDecl);
      const pairAt = body.indexOf(pair);
      expect(declAt, `${label} binds the canonical spelling`).toBeGreaterThanOrEqual(0);
      expect(pairAt, `${label} lists the canonical spelling before the raw one`).toBeGreaterThan(
        declAt,
      );
    }

    // resolveResidencyGroup and catalogResidencyGroupOf take their lexical
    // candidates from the pair helpers pinned above.
    expect(
      admitMeasureSrc.split("admitMeasureResidencyRels(modelRel, modelsDir)").length - 1,
      "both admit measure branches pass admitMeasureResidencyRels",
    ).toBe(2);
    expect(enclosingBody(coordinatorSrc, "export function catalogResidencyGroupOf(")).toContain(
      "const lexical = profileGroupRels(rel);",
    );

    // admit measure: the manifest label decides before any catalog spelling.
    const resolveBody = enclosingBody(admitMeasureSrc, "function resolveResidencyGroup(");
    const labelAt = resolveBody.indexOf("residencyGroupLabelOf(");
    expect(labelAt, "resolveResidencyGroup reads the manifest label").toBeGreaterThanOrEqual(0);
    expect(
      resolveBody.indexOf("catalog.findByRel("),
      "resolveResidencyGroup reads the manifest label before the catalog",
    ).toBeGreaterThan(labelAt);
  });

  test("the matrix gate consults the real path before the ModelSpec.name fallback", () => {
    const src = readOrEmpty(join(REPO, "packages/eval/src/matrix/launch-gate.ts"));
    const body = enclosingBody(src, "export function launchGateRefusal(");
    expect(body, "launchGateRefusal body").not.toBe("");
    // gguf_path lexical, then real path, then name canonicalized, then name raw.
    const steps = [
      "isBeneathRoot(rel) ? catalog.findByRel(rel) : null",
      "realRelUnder(",
      "nameGateRel(",
      "catalog.findByRel(name)",
    ];
    let prev = "";
    let prevAt = -1;
    for (const step of steps) {
      const stepAt = body.indexOf(step);
      expect(stepAt, `launchGateRefusal calls ${step}`).toBeGreaterThanOrEqual(0);
      expect(stepAt, `launchGateRefusal calls ${step} after ${prev}`).toBeGreaterThan(prevAt);
      prev = step;
      prevAt = stepAt;
    }
    // The canonical name lookup also runs only after the real-path lookup.
    expect(
      body.indexOf("catalog.findByRel(nameRel)"),
      "launchGateRefusal looks up the canonical name after realRelUnder",
    ).toBeGreaterThan(body.indexOf("realRelUnder("));
  });

  test("every real-path helper resolves both sides and treats an escape as a miss", () => {
    const helpers: { file: string; signature: string; unsetRootMiss: boolean }[] = [
      {
        file: "packages/cli/src/commands/eval.ts",
        signature: "function evalSandboxLaunchRealRel(",
        unsetRootMiss: true,
      },
      {
        file: "packages/cli/src/commands/keepAlive.ts",
        signature: "function keepAliveRealRel(",
        unsetRootMiss: true,
      },
      {
        file: "packages/cli/src/commands/bench.ts",
        signature: "function benchLaunchRealRel(",
        unsetRootMiss: true,
      },
      {
        file: "packages/cli/src/commands/admit-measure.ts",
        signature: "function admitMeasureRealRel(",
        unsetRootMiss: true,
      },
      {
        file: "packages/remote/src/router.ts",
        signature: "function agentLaunchRealRel(",
        unsetRootMiss: true,
      },
      {
        file: "packages/remote/src/residency/coordinator.ts",
        signature: "function profileRealRel(",
        unsetRootMiss: true,
      },
      {
        file: "packages/eval/src/matrix/launch-gate.ts",
        signature: "function realRelUnder(",
        unsetRootMiss: false,
      },
    ];
    for (const { file, signature, unsetRootMiss } of helpers) {
      const body = enclosingBody(readOrEmpty(join(REPO, file)), signature);
      expect(body, `${signature} body`).not.toBe("");
      // Symlinks resolved on both the models root and the launched path.
      expect(body.split("realpathSync(").length - 1, `${signature} resolves both sides`).toBe(2);
      // A real path outside the real root, or a resolution failure (dangling
      // symlink), returns null.
      expect(body, `${signature} escape returns null`).toMatch(/\?\s*\w+\s*:\s*null;/);
      expect(body, `${signature} escape check`).toMatch(
        /startsWith\(`\.\.\$\{sep\}`\)|isBeneathRoot\(/,
      );
      expect(body, `${signature} dangling symlink is a miss`).toMatch(/catch \{\s*return null;/);
      if (unsetRootMiss) {
        const unsetAt = body.search(/if \(!\w+\) return null;/);
        expect(unsetAt, `${signature} unset root is a miss`).toBeGreaterThanOrEqual(0);
        expect(body.indexOf("realpathSync("), `${signature} checks the root first`).toBeGreaterThan(
          unsetAt,
        );
      }
    }
  });
});
