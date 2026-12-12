import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { expectPins, flat, readOrEmpty, REPO, sectionBody, SECTIONS } from "./helpers.js";

// Part of #284
// Pins the managed evict-idle preview contract: owner-only transport input,
// no local NotHeld row substitution, and a hard refusal for wet runs.
describe("#284 CLI residency evict-idle --managed", () => {
  test("D1: operator idle eviction documents the managed preview contract", () => {
    const section = flat(sectionBody(SECTIONS.operatorIdleEviction) ?? "");

    expectPins(section, "cli evict-idle managed preview", [
      "`llamactl residency evict-idle --node <name> --managed [--json]`",
      "authenticated managed agent",
      "never sends `targets`",
      "`ManagedOwnerUnavailable`",
      "`--managed` with `--yes` is refused",
      "no `NotHeld` substitution",
    ]);
  });

  test("D2: residency source pins managed-owner reporting and the wet refusal", () => {
    const src = readOrEmpty(join(REPO, "packages/cli/src/commands/residency.ts"));

    expect(src).toContain('reportManagedOwnerUnavailable("evict-idle"');
    expect(src).toContain("--managed is a read-only preview");
  });
});
