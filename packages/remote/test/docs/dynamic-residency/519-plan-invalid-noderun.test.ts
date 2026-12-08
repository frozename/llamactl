import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519
// Kills: shipping the residencyPlan NodeRunInvalid refusal undocumented, or
// documenting it without the invalidNodeRunPlanRefusal helper wired into
// buildResidencyPlan and listInvalidNodeRuns wired into residencyPlanFor.
describe("#519 residencyPlan invalid-NodeRun refusal", () => {
  test("D1: the knobs section documents the refusal, its winner rule and its blind spot", () => {
    // kills: shipping the refusal undocumented, or pinning a rule the fix
    // does not implement (a valid NodeRun winning, the YAML-parse gap).
    const knobs = flat(sectionBody(SECTIONS.knobs) ?? "");
    for (const pin of [
      "refuse with `NodeRunInvalid` when no valid NodeRun is named `node` but a NodeRun file named for it fails validation",
      "A valid NodeRun named `node` still wins over an invalid file, even an invalid `<node>.yaml`",
      "A NodeRun file that does not parse as YAML is not detected",
      "`invalidNodeRunPlanRefusal`",
    ]) {
      expect(knobs, `knobs pin ${pin}`).toContain(pin);
    }
  });

  test("D2: the status/plan/apply section closes the pre-sizing refusal list with NodeRunInvalid", () => {
    // kills: the refusal not being added to the closed pre-sizing refusal
    // list the knob and warning docs enumerate.
    const statusPlanApply = flat(sectionBody(SECTIONS.statusPlanApply) ?? "");
    expect(statusPlanApply).toContain("`UnknownMemory`, `LifecycleUnreadable`, `NodeRunInvalid`)");
  });

  test("D3: procedures.ts and router.ts implement the refusal", () => {
    // kills: the documented refusal having no implementing helper, the
    // helper not being called from buildResidencyPlan with the router's
    // invalid-file report, or residencyPlanFor dropping the valid NodeRuns.
    const src = readOrEmpty(join(REPO, "packages/remote/src/residency/procedures.ts"));
    const helper = enclosingBody(src, "function invalidNodeRunPlanRefusal(");
    for (const pin of ['"NodeRunInvalid"', "compareStrings", ".yaml"]) {
      expect(helper, `helper pin ${pin}`).toContain(pin);
    }
    const plan = enclosingBody(src, "export function buildResidencyPlan(");
    expect(plan).toContain("invalidNodeRunPlanRefusal(");
    expect(plan).toContain("input.invalidNodeRuns");

    const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
    const planFor = enclosingBody(routerSrc, "function residencyPlanFor(");
    expect(planFor).toContain("listInvalidNodeRuns(workloadsDir)");
    expect(planFor).toContain("nodeRuns,");
  });
});
