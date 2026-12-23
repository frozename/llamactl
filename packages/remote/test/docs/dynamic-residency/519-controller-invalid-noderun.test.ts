import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

describe("#519 controller invalid NodeRun warnings", () => {
  test("D1 RED: the knobs section documents invalid NodeRun detection and controller output", () => {
    const knobs = flat(sectionBody(SECTIONS.knobs) ?? "");

    expect(knobs).toContain("`invalidNodeRunWarning`");
    expect(knobs).toContain("`invalidNodeRunLines`");
    expect(knobs).toContain("fail NodeRun validation");
    expect(knobs).toContain("noderun file <file>: warning: <text>");
    expect(knobs).toContain("an optional `invalid` field");
  });

  test("D2 RED: reconcileNodeRunsOnce computes the invalid-file report", () => {
    const body = enclosingBody(
      readOrEmpty(join(REPO, "packages/remote/src/workload/noderun-reconciler.ts")),
      "export async function reconcileNodeRunsOnce(",
    );

    expect(body).toContain("listInvalidNodeRuns(");
  });

  test("D3 RED: the controller exposes an invalid NodeRun line formatter", () => {
    const controller = readOrEmpty(join(REPO, "packages/cli/src/commands/controller.ts"));

    expect(controller).toContain("export function invalidNodeRunLines(");
  });
});
