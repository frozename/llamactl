import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  enclosingBody,
  expectPins,
  flat,
  readOrEmpty,
  REPO,
  sectionBody,
  SECTIONS,
} from "./helpers.js";

// Part of #284
// Kills: shipping the managed idle-eviction preview undocumented, omitting the
// ManagedOwnerUnavailable refusal, or forwarding wet-run targets to the owner.
describe("#284 MCP residency.evictIdle managed owner preview", () => {
  test("D1: operator idle eviction documents the managed owner preview contract", () => {
    const section = flat(sectionBody(SECTIONS.operatorIdleEviction) ?? "");

    expectPins(section, "mcp managed evict-idle preview", [
      "optional `managed: true`",
      "`ManagedOwnerUnavailable`",
      "authenticated agent resolved through kubeconfig",
      "never sends `targets`",
    ]);
    expect(section).not.toContain("takes `node` only");
  });

  test("D2: residency tool source pins managed forwarding and node-only owner input", () => {
    const src = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));
    const body = enclosingBody(src, "function registerResidencyEvictIdle(");

    expect(body).not.toBe("");
    expect(body).toContain("client.residencyEvictIdle.mutate({ node: input.node }");
    expect(body).toContain("caller.residencyEvictIdle({ node: input.node })");
    expect(body).toContain("managedOwnerUnavailable(input.node, error)");
    expect(body).not.toMatch(/targets\s*:/);
    expect(body).not.toContain("input.targets");
  });
});
