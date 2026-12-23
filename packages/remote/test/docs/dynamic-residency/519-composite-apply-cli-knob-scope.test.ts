import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519

describe("#519 composite apply CLI knob-scope warnings", () => {
  test("D1: the knobs section documents composite apply warning scope and output stability", () => {
    // Kills: docs omitting the composite surface, the exclusion rules, or the
    // local-only dispatch boundary.
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "`llamactl composite apply`",
      "`composite apply: warning:`",
      "`nodeRunKnobScopeWarnings`",
      "sorted by `metadata.name`",
      "`--dry-run`",
      "`auto`",
      "`isLocalDispatch`",
      "remote node",
      "(Part of #519)",
    ];
    const paragraph = paragraphs.find((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(paragraph, "composite apply knob-scope warning paragraph").not.toBeUndefined();
    const text = paragraph ?? "";
    expect(text).toMatch(/stdout\b[^.]*\bunchanged|\bunchanged\b[^.]*\bstdout/);
    expect(text).toMatch(/exit code\b[^.]*\bunchanged|\bunchanged\b[^.]*\bexit code/);
  });

  test("D2: composite apply uses the shared projection and stays inside local dispatch", () => {
    // Kills: composite apply reimplementing the warning projection, skipping
    // the NodeRun store read, or warning after routing to a remote node.
    const source = readOrEmpty(join(REPO, "packages/cli/src/commands/composite.ts"));
    expect(source).toContain("nodeRunKnobScopeWarnings(");
    expect(source).toContain("listNodeRuns(");
    expect(source).toContain("isLocalDispatch(");
  });
});
