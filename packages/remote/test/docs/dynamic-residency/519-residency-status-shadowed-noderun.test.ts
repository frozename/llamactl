import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { expectPins, flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519: docs and implementation surfaces must agree that shadowed
// NodeRun files are reported by residencyStatus and rendered by the CLI after
// the knob-scope warnings. At the pinned base every pin below is absent, so
// both cases fail BY ASSERTION — never by an import or type error.
describe("#519 residency status shadowed NodeRun warnings", () => {
  test("D1: the knobs section documents shadowedNodeRunWarnings and its ordering", () => {
    const knobs = flat(sectionBody(SECTIONS.knobs) ?? "");
    expect(knobs).toContain("`shadowedNodeRunWarnings`");
    expect(knobs).toContain("after the knob-scope and shadowed-file warnings");
  });

  test("D2: source pins wire shadowed NodeRuns through the store report, router, status and CLI", () => {
    const procedures = readOrEmpty(join(REPO, "packages/remote/src/residency/procedures.ts"));
    expectPins(procedures, "procedures", ["shadowedNodeRunWarnings"]);

    const router = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
    expectPins(router, "router", ["listShadowedNodeRuns("]);

    const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/residency.ts"));
    expectPins(cli, "cli", ["s.shadowedNodeRunWarnings"]);
  });
});
