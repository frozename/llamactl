import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, expectPins, flat, readOrEmpty, REPO } from "./helpers.js";

// Part of #519
// Kills: shipping the CLI residency-policy eviction refusal reporting
// undocumented, or implementing it without the shared reason set in the CLI.
describe("#519 cli apply residency policy refusal", () => {
  test("D1 the residency-policy refusal contract is documented for the CLI", () => {
    const matches = doc
      .split(/\n\n+/)
      .filter(
        (paragraph) =>
          paragraph.includes("`apply: residency policy refused: <reason>`") &&
          paragraph.includes("`applyModelRunFromRaw`"),
      );
    expect(matches).toHaveLength(1);
    expectPins(matches[0] ?? "", "#519 CLI apply refusal paragraph", [
      "`llamactl apply -f`",
      "`--evict`",
      "`EvictMinResidency`",
      "`EvictMinResidencyUnknown`",
      "`EvictCooldown`",
      "`EvictCooldownUnknown`",
      "`apply: admission refused: <reason>`",
      "ModelHost",
      "(Part of #519)",
    ]);
  });

  test("D2 the CLI refusal helper and reason set exist", () => {
    const src = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));

    const helper = enclosingBody(src, "function residencyPolicyEvictRefusalReason(");
    expect(helper, "residencyPolicyEvictRefusalReason signature").not.toBe("");
    expectPins(flat(helper), "residencyPolicyEvictRefusalReason", [
      '"False"',
      "APPLY_RESIDENCY_POLICY_EVICT_REASONS",
    ]);

    const setStart = src.indexOf("const APPLY_RESIDENCY_POLICY_EVICT_REASONS");
    expect(setStart).toBeGreaterThanOrEqual(0);
    const setEnd = src.indexOf("]);", setStart);
    const setBody = src.slice(setStart, setEnd === -1 ? src.length : setEnd);
    for (const reason of [
      '"EvictMinResidency"',
      '"EvictMinResidencyUnknown"',
      '"EvictCooldown"',
      '"EvictCooldownUnknown"',
    ]) {
      expect(setBody, `APPLY_RESIDENCY_POLICY_EVICT_REASONS ${reason}`).toContain(reason);
    }
  });
});
