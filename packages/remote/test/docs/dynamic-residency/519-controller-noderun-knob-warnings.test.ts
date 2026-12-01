import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519.
// Kills: shipping controller-pass NodeRun knob warnings undocumented, dropping
// the inline warning computation, or losing the controller output prefix.
describe("#519 controller NodeRun knob warnings", () => {
  test("D1: the knobs section documents controller-pass warnings", () => {
    const knobs = flat(sectionBody(SECTIONS.knobs) ?? "");
    expect(knobs).toContain("`llamactl controller serve`");
    expect(knobs).toContain("`reconcileNodeRunsOnce`");
    expect(knobs).toContain("`warnings`");
    expect(knobs).toContain("noderun/<name> on <node>: warning: <text>");
    expect(knobs).toContain("every pass");
  });

  test("D2: reconcileNodeRunsOnce computes both warning kinds inline", () => {
    const body = enclosingBody(
      readOrEmpty(join(REPO, "packages/remote/src/workload/noderun-reconciler.ts")),
      "export async function reconcileNodeRunsOnce(",
    );
    expect(body).toContain("nodeRunKnobScopeMismatch(manifest)");
    expect(body).toContain("nodeRunInertKnobWarnings(manifest)");
  });

  test("D3: the controller prints warning lines", () => {
    const controller = readOrEmpty(join(REPO, "packages/cli/src/commands/controller.ts"));
    expect(controller).toContain(": warning: ");
  });
});
