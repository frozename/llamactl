import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, expectPins, readOrEmpty, REPO } from "./helpers.js";

// Part of #519
// Kills: shipping the thrown residency-policy refusal mapping undocumented,
// or implementing it without a dedicated helper wired into the dispatch
// catch. At the pinned base the paragraph does not exist and the helper
// does not, so D1 and D2 fail by assertion while the guards pass.
describe("#519 ops-chat workload.apply thrown residency policy refusal", () => {
  test("D1 the thrown residency-policy refusal contract is documented for Ops Chat", () => {
    const matches = doc
      .split(/\n\n+/)
      .filter(
        (paragraph) =>
          paragraph.includes("`opsChatResidencyPolicyRefusal`") &&
          paragraph.includes("`opsChatThrownResidencyPolicyRefusal`"),
      );
    expect(matches).toHaveLength(1);
    expect(matches[0] ?? "", "#519 thrown refusal paragraph").not.toBe("");
    expectPins(matches[0] ?? "", "#519 thrown refusal paragraph", [
      "`applyAgentWorkload`",
      "refusing to evict",
      "`apply_refused`",
      "`INTERNAL_SERVER_ERROR`",
      "ModelRun and ModelHost",
      "(Part of #519)",
    ]);
  });

  test("D2 the thrown refusal helper exists and dispatch wires it", () => {
    const src = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));

    const helper = enclosingBody(src, "export function opsChatThrownResidencyPolicyRefusal(");
    expect(helper, "opsChatThrownResidencyPolicyRefusal signature").not.toBe("");
    expectPins(helper, "opsChatThrownResidencyPolicyRefusal", [
      '"llamactl.workload.apply"',
      '"apply_refused"',
      "EVICT_RESIDENCY_POLICY_REASONS",
    ]);

    const dispatchBody = enclosingBody(src, "export async function dispatchOpsChatTool(");
    expect(dispatchBody, "dispatchOpsChatTool signature").not.toBe("");
    expect(dispatchBody).toContain("opsChatThrownResidencyPolicyRefusal(");
  });

  // Guard: the stop-fence helper stays focused on stop-fence reasons; the
  // residency-policy mappings live beside it, not inside it.
  test("D3 the stop-fence helper carries no residency-policy mapping", () => {
    const src = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));
    const helper = enclosingBody(src, "function opsChatStopRefusal(");
    expect(helper, "opsChatStopRefusal signature").not.toBe("");
    for (const pin of ["EvictCooldown", "EvictMinResidency"]) {
      expect(helper, pin).not.toContain(pin);
    }
  });
});
