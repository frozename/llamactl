// Part of #519
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(
  sectionBody(/^### Arguments, output and refusals of enable and disable$/) ?? "",
);
const setEnabledSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/setEnabled.ts"));

const SENTENCES = [
  "When `enable` of a ModelRun fails because the NodeRun residency policy refused an eviction victim, a second line `enable: residency policy refused: <reason>` follows instead, where `<reason>` is `EvictMinResidency`, `EvictMinResidencyUnknown`, `EvictCooldown` or `EvictCooldownUnknown`.",
  "It is read from the first `False` condition carrying one of those reasons, and other eviction refusals print no such line.",
  "A ModelHost enable prints only the error line, because its failure outcome carries no such reason.",
  "(Part of #519)",
];

describe("#519 enable residency policy refusal docs", () => {
  test("D1: section documents the residency policy refusal line", () => {
    for (const sentence of SENTENCES) {
      expect(section, `missing sentence: ${sentence}`).toContain(sentence);
    }
  });

  test("D2: the residency line is documented after the admission refusal line", () => {
    const anchorAt = section.indexOf("`<verb>: admission refused: <reason>`");
    expect(anchorAt, "admission refusal anchor").toBeGreaterThanOrEqual(0);
    const residencyAt = section.indexOf(SENTENCES[0] ?? "");
    expect(residencyAt, "residency refusal sentence").toBeGreaterThan(anchorAt);
  });

  test("S1: setEnabled.ts pins the residency refusal reasons and keeps the #522 pins", () => {
    expect(setEnabledSrc).toContain("residency policy refused: ");
    expect(setEnabledSrc).toContain("EvictMinResidencyUnknown");
    expect(setEnabledSrc).toContain("EvictCooldownUnknown");
    expect(setEnabledSrc).toContain("admission refused: ");
    expect(setEnabledSrc, "shared toggle writes nothing to stderr").not.toContain("process.stderr");
    expect(setEnabledSrc, "shared toggle prints no warning lines").not.toContain("warning: ");
  });
});
