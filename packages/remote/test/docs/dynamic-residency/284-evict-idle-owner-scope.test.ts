import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { expectPins, flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #284 (DF-11): the owner-scoped eviction preview must be documented
// and wired through the same managed-owner context as the other owner reads.
describe("#284 evict-idle owner scope", () => {
  test("D1: operator idle eviction documents managed-owner scoping", () => {
    expectPins(flat(sectionBody(SECTIONS.operatorIdleEviction) ?? ""), "operator idle eviction", [
      "resolves `node` through the managed owner",
      "an authenticated alias",
      "the owner's NodeRun supplies the window",
      "`LLAMACTL_NODE_NAME` is not consulted",
      "wet run (`targets`) is unchanged",
      "`ManagedIdleEvictionRequiresOwner`",
      "the serving agent's managed owner context",
    ]);
  });

  test("D2: source pins wire the owner scope through the router and Ops Chat", () => {
    const router = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
    const start = router.indexOf("residencyEvictIdle: t.procedure");
    const end = start === -1 ? -1 : router.indexOf("workloadApply:", start);
    const procedure = start === -1 ? "" : router.slice(start, end === -1 ? undefined : end);
    expect(start).not.toBe(-1);
    expect(procedure).toContain("profileOwner(input.node, ctx.managedLaunchAdmission)");
    expect(procedure).toContain("knobScope:");
    expect(procedure).toContain('refuseLegacyManagedMutation("ManagedIdleEvictionRequiresOwner")');

    const os = router.indexOf("const ownerScoped =");
    const oe = os === -1 ? -1 : router.indexOf("const caller = ownerScoped", os);
    const list = os === -1 ? "" : router.slice(os, oe === -1 ? undefined : oe);
    expect(os).not.toBe(-1);
    expect(list).toContain('"llamactl.residency.evictIdle"');
    expect(list).not.toContain('"llamactl.residency.profiles"');
  });
});
