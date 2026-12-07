import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, expectPins, flat, readOrEmpty, REPO } from "./helpers.js";

// Part of #519
// Kills: shipping the Ops Chat residency-policy refusal mapping undocumented,
// or implementing it without the shared reason set inside ops-chat dispatch.
describe("#519 ops-chat workload.apply residency policy refusal", () => {
  const needle = "workloadApply refused by the residency policy (<reason>): <message>";

  test("D1 the residency-policy refusal contract is documented for Ops Chat", () => {
    const matches = doc
      .split(/\n\n+/)
      .filter(
        (paragraph) =>
          paragraph.includes("`opsChatResidencyPolicyRefusal`") &&
          paragraph.includes(needle) &&
          !paragraph.includes("`workloadApplyToolResult`"),
      );
    expect(matches).toHaveLength(1);
    expectPins(matches[0] ?? "", "#519 Ops Chat refusal paragraph", [
      "Ops Chat",
      "`llamactl.workload.apply`",
      "`dispatchOpsChatTool`",
      "`operatorRunTool`",
      needle,
      "`EvictMinResidency`",
      "`EvictMinResidencyUnknown`",
      "`EvictCooldown`",
      "`EvictCooldownUnknown`",
      "`apply_refused`",
      "(Part of #519)",
    ]);
  });

  test("D2 the stale 'not mapped yet' disclaimer is gone", () => {
    expect(flat(doc)).not.toContain("The Ops Chat dispatcher does not map these reasons yet.");
  });

  test("D3 the dispatch-side refusal helper and reason set exist", () => {
    const src = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));

    const helper = enclosingBody(src, "function opsChatResidencyPolicyRefusal(");
    expect(helper, "opsChatResidencyPolicyRefusal signature").not.toBe("");
    expectPins(helper, "opsChatResidencyPolicyRefusal", [
      '"llamactl.workload.apply"',
      '"apply_refused"',
      "residency policy",
      "EVICT_RESIDENCY_POLICY_REASONS",
    ]);

    const setStart = src.indexOf("const EVICT_RESIDENCY_POLICY_REASONS = new Set([");
    expect(setStart).toBeGreaterThanOrEqual(0);
    const setEnd = src.indexOf("]);", setStart);
    const setBody = src.slice(setStart, setEnd === -1 ? src.length : setEnd);
    for (const reason of [
      '"EvictMinResidency"',
      '"EvictMinResidencyUnknown"',
      '"EvictCooldown"',
      '"EvictCooldownUnknown"',
    ]) {
      expect(setBody, `EVICT_RESIDENCY_POLICY_REASONS ${reason}`).toContain(reason);
    }
    expect(setBody).not.toContain("StopRefused");

    const dispatchBody = enclosingBody(src, "export async function dispatchOpsChatTool(");
    expect(dispatchBody, "dispatchOpsChatTool signature").not.toBe("");
    expect(dispatchBody).toContain("opsChatResidencyPolicyRefusal(");
  });

  // Guard: the stop-fence helper stays focused on stop-fence reasons; the
  // residency-policy mapping lives beside it, not inside it.
  test("G7 the stop-fence helper carries no residency-policy mapping", () => {
    const src = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));
    const helper = enclosingBody(src, "function opsChatStopRefusal(");
    expect(helper, "opsChatStopRefusal signature").not.toBe("");
    for (const pin of ["EvictCooldown", "EvictMinResidency", "EVICT_RESIDENCY_POLICY_REASONS"]) {
      expect(helper, pin).not.toContain(pin);
    }
  });
});
