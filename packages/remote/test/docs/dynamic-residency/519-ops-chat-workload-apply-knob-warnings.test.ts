import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519

describe("#519 Ops Chat workload.apply dry-run knob warnings", () => {
  test("D1: the knobs section documents the Ops Chat dry-run warning contract", () => {
    const paragraphs = (sectionBody(SECTIONS.knobs) ?? "")
      .split(/\n\s*\n/)
      .map((paragraph) => flat(paragraph));
    const opsChatPins = [
      "Ops Chat",
      "`llamactl.workload.apply`",
      "`packages/remote/src/ops-chat/dispatch.ts`",
      "`knobScopeWarnings`",
      "`inertKnobWarnings`",
      "`nodeRunKnobScopeWarnings`",
      "`nodeRunInertKnobWarnings`",
      "`wouldApply`",
      "(Part of #519)",
    ];
    const paragraph = paragraphs.find((candidate) =>
      opsChatPins.every((pin) => candidate.includes(pin)),
    );
    expect(paragraph, "Ops Chat workload.apply knob warning paragraph").not.toBeUndefined();
    const text = paragraph ?? "";
    expect(text).toMatch(/`wouldApply`[^.]*\bunchanged/);
    expect(text).toMatch(/wet[^.]*\b(unchanged|carries no)/);

    const mcpPins = [
      "`llamactl.workload.apply`",
      "`dryRun`",
      "`knobScopeWarnings`",
      "`nodeRunKnobScopeWarnings`",
      "sorted by `metadata.name`",
      "`would`",
      "(Part of #519)",
    ];
    const mcpParagraph = paragraphs.find((candidate) =>
      mcpPins.every((pin) => candidate.includes(pin)),
    );
    expect(mcpParagraph, "MCP workload.apply knob warning paragraph").not.toBeUndefined();
    expect(mcpParagraph ?? "").not.toContain("Ops Chat");
  });

  test("D2: Ops Chat workload.apply uses the shared NodeRun warning projections", () => {
    const src = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));
    const start = src.indexOf('case "llamactl.workload.apply"');
    const rest = start === -1 ? "" : src.slice(start);
    const end = rest.indexOf('case "', 1);
    const slice = end === -1 ? rest : rest.slice(0, end);

    expect(slice).toContain("knobScopeWarnings");
    expect(slice).toContain("inertKnobWarnings");
    expect(src).toContain("nodeRunKnobScopeWarnings(");
    expect(src).toContain("nodeRunInertKnobWarnings(");
    expect(src).toContain("listNodeRuns(");
  });
});
