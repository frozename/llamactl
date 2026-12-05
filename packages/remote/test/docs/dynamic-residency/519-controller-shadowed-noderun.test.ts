import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

describe("#519 controller shadowed NodeRun warnings", () => {
  test("D1 RED: the knobs section documents shadowed NodeRun detection and controller output", () => {
    const knobs = flat(sectionBody(SECTIONS.knobs) ?? "");

    expect(knobs).toContain("`listShadowedNodeRuns`");
    expect(knobs).toContain("`shadowedNodeRunWarning`");
    expect(knobs).toContain("`shadowed`");
    expect(knobs).toContain("noderun file <file>: warning: <text>");
  });

  test("D2 RED: reconcileNodeRunsOnce computes the shadowed-file report", () => {
    const body = enclosingBody(
      readOrEmpty(join(REPO, "packages/remote/src/workload/noderun-reconciler.ts")),
      "export async function reconcileNodeRunsOnce(",
    );

    expect(body).toContain("listShadowedNodeRuns(");
  });

  test("D3 RED: the controller exposes a shadowed NodeRun line formatter", () => {
    const controller = readOrEmpty(join(REPO, "packages/cli/src/commands/controller.ts"));

    expect(controller).toContain("export function shadowedNodeRunLines(");
  });
});
