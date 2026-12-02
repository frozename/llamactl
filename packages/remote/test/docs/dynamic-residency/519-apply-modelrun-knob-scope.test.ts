import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519

describe("#519 apply workload knob-scope warnings", () => {
  test("D1: the knobs section documents apply-time ModelRun and ModelHost scope warnings", () => {
    // Kills: the docs omitting the apply surface, the output contract, or the warning order.
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const pins = [
      "`llamactl apply -f`",
      "ModelRun",
      "ModelHost",
      "`apply: warning:`",
      "`nodeRunKnobScopeMismatch`",
      "sorted by `metadata.name`",
      "(Part of #519)",
    ];
    const paragraph = paragraphs.find((candidate) => pins.every((pin) => candidate.includes(pin)));
    expect(paragraph, "apply knob-scope warning paragraph").not.toBeUndefined();
    const text = paragraph ?? "";
    expect(text).toMatch(/exit code\b[^.]*\bunchanged|\bunchanged\b[^.]*\bexit code/);
    expect(text).toMatch(/stdout\b[^.]*\bunchanged|\bunchanged\b[^.]*\bstdout/);
    // Kills: the docs dropping the local ModelHost hand-off exception.
    expect(text).toMatch(
      /`spec\.node: local`[^.]*\bhands off\b[^.]*`handoffOrRefuseLocalModelHost`[^.]*: it returns before the warning and prints no such line\./,
    );
  });

  test("D2: source pins apply warnings to the shared helper and its remote export", () => {
    // Kills: apply reimplementing the projection, or the CLI being unable to import it.
    const workloadSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));
    expect(workloadSrc).toContain("nodeRunKnobScopeWarnings(");

    const indexSrc = readOrEmpty(join(REPO, "packages/remote/src/index.ts"));
    expect(indexSrc).toMatch(
      /export \{[^;]*nodeRunKnobScopeWarnings[^;]*\} from "\.\/residency\/procedures\.js";/,
    );
  });
});
