import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #519
// Kills: wiring the fail-closed invalid-NodeRun evict refusal without the
// doc paragraph that names the invalid-file cause and the EvictMinResidencyUnknown
// reason, or dropping the listInvalidNodeRuns scan / the min-residency gate
// from apply.ts.
describe("#519 apply --evict with an invalid NodeRun file", () => {
  test("D1: the knobs section documents the fail-closed invalid-NodeRun evict refusal", () => {
    const knobs = flat(sectionBody(SECTIONS.knobs) ?? "");
    for (const pin of [
      "`listInvalidNodeRuns`",
      "`EvictMinResidencyUnknown`",
      "fails NodeRun validation",
    ]) {
      expect(knobs, `knobs section pin ${pin}`).toContain(pin);
    }
    expect(knobs, "knobs section pin sentence fragment").toContain(
      "a NodeRun file for it fails NodeRun validation",
    );
  });

  test("D2: apply.ts scans invalid NodeRun files in the evict min-residency gate", () => {
    const src = readOrEmpty(join(REPO, "packages/remote/src/workload/apply.ts"));
    expect(src).toContain("listInvalidNodeRuns(");
    const gate = enclosingBody(src, "function checkEvictMinResidency(");
    for (const pin of ["minResidencySeconds", "EvictMinResidency"]) {
      expect(gate, `checkEvictMinResidency pin ${pin}`).toContain(pin);
    }
  });
});
