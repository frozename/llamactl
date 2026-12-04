import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody, sectionRe } from "./helpers.js";

// Part of #517
// Kills: the in-run held-group doc sentence missing or reworded, the judge
// boot ignoring exclusiveGroupOf, the model boot not keying the rule on
// boot.owned, the CLI not wiring matrixExclusiveGroup, or the export missing.
describe("#517 eval matrix judge held group", () => {
  test("doc and source pin the run-owned model holding the judge's exclusive group", () => {
    const section = flat(sectionBody(sectionRe("direct modelhost start and stop")) ?? "");
    expect(section).toContain(
      "A judge boot also refuses before it reads the store when this matrix run itself spawned the model under test (`ensureModelServing` returned `owned: true`) and `matrixExclusiveGroup` (`packages/eval/src/matrix/launch-gate.ts`) resolves the judge and that model to the same declared-exclusive residency group, because that sandbox engine records no `residency_states` row: the judge boot throws `eval matrix: residency lifecycle refused <judge> downloaded -> loading: ExclusiveGroupOccupied: exclusive group <group> is held by <model> (booted by this eval matrix run)` and writes the workload's error cell without spawning, while an adopted model engine leaves the judge to the store gate (#517).",
    );

    const runnerSrc = readOrEmpty(join(REPO, "packages/eval/src/matrix/runner.ts"));
    const workloadCellBody = enclosingBody(runnerSrc, "async function runWorkloadCell(");
    expect(workloadCellBody, "runWorkloadCell body").not.toBe("");
    expect(workloadCellBody).toContain("exclusiveGroupOf");
    expect(workloadCellBody).toContain("launchRefusal");

    const modelCellsBody = enclosingBody(runnerSrc, "async function runModelCells(");
    expect(modelCellsBody, "runModelCells body").not.toBe("");
    expect(modelCellsBody).toContain("boot.owned");

    const cliBody = enclosingBody(
      readOrEmpty(join(REPO, "packages/eval/src/matrix/cli.ts")),
      "async function main(",
    );
    expect(cliBody, "matrix cli main body").not.toBe("");
    expect(cliBody).toContain("exclusiveGroupOf: matrixExclusiveGroup");
    expect(cliBody).toContain("launchRefusal: matrixLaunchRefusal");

    const gateSrc = readOrEmpty(join(REPO, "packages/eval/src/matrix/launch-gate.ts"));
    expect(gateSrc).toContain("export function matrixExclusiveGroup(");
  });
});
