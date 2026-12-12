// Part of #806: docs/self-update.md describes the install-systemd --kill-mode=mixed drop-in refusal
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { readFileSync } from "../src/safe-fs.js";

const REPO = resolve(import.meta.dir, "../../..");
const doc = readFileSync(resolve(REPO, "docs/self-update.md"), "utf8");

function managersSection(): string {
  const start = doc.indexOf("## Service managers");
  const end = doc.indexOf("## Configuration");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThanOrEqual(0);
  return doc.slice(start, end).replaceAll(/\s+/g, " ");
}

describe("docs/self-update.md install-systemd drop-in refusals", () => {
  test("R1: documents that a reinstall keeps the unit's drop-ins", () => {
    expect(managersSection()).toContain(
      "A reinstall rewrites only the main unit file, so the unit's existing drop-ins keep applying",
    );
  });

  test("R2: documents the drop-in LLAMACTL_ENGINE_SCOPE=off refusal", () => {
    expect(managersSection()).toContain(
      "refuses when their `Environment=` and `EnvironmentFile=` settings, applied in drop-in order, leave `LLAMACTL_ENGINE_SCOPE=off`",
    );
  });

  test("R3: documents the unreadable drop-in refusal", () => {
    expect(managersSection()).toContain("or when a drop-in that systemd lists cannot be read");
  });

  test("R4: documents that --dry-run skips the drop-in and cgroup checks", () => {
    expect(managersSection()).toContain("`--dry-run` skips the drop-in and cgroup checks");
  });

  test("G1: install-systemd reads drop-ins and reports their exact sources", () => {
    const src = readFileSync(
      resolve(REPO, "packages/cli/src/commands/agent-install/systemd.ts"),
      "utf8",
    );
    expect(src).toContain('"DropInPaths"');
    expect(src).toContain("a reinstall rewrites only the main unit, so drop-ins keep applying");
    expect(src).toContain("cannot read drop-in ${path} listed by systemd");
    expect(src).toContain("(set by drop-in ${source.path})");
    expect(src).toContain(
      "(set by EnvironmentFile ${source.file} from drop-in ${source.dropInPath})",
    );
  });

  test("G2: install-systemd gates drop-in and cgroup checks behind dry-run", () => {
    const src = readFileSync(
      resolve(REPO, "packages/cli/src/commands/agent-install/systemd.ts"),
      "utf8",
    );
    const dropInGate = src.indexOf('parsed.killMode === "mixed" && !parsed.dryRun');
    // Dry-run warns about the engine scope and returns before the cgroup guard runs.
    const dryRunReturn = src.search(
      /if \(parsed\.dryRun\) \{\s*warnEngineScopeNotRequired\(deps, parsed, envResult\.scope\);\s*return \{ exitCode: null, unitLoaded: false \};\s*\}/,
    );
    const cgroupGuard = src.indexOf("const guard = checkKillModeCgroup(deps, parsed, targets);");
    expect(dropInGate).toBeGreaterThanOrEqual(0);
    expect(dryRunReturn).toBeGreaterThanOrEqual(0);
    expect(cgroupGuard).toBeGreaterThanOrEqual(0);
    expect(dropInGate < cgroupGuard).toBe(true);
    expect(dryRunReturn < cgroupGuard).toBe(true);
  });
});
