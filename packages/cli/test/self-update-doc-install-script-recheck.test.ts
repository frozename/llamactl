// Part of #806: docs/self-update.md describes the install script's KillMode=mixed re-check before the unit write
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

describe("docs/self-update.md install-script KillMode re-check", () => {
  test("R1: documents the install script checking KillMode again before the unit write", () => {
    expect(managersSection()).toContain(
      "and checks it again on Linux right before it writes the unit file",
    );
  });

  test("R2: documents the registered node and existing unit state after a second-check refusal", () => {
    expect(managersSection()).toContain(
      "A refusal at that second check leaves the node registered and the existing unit with its current KillMode",
    );
  });

  test("R3: documents refusal when systemctl disappears before the unit write", () => {
    expect(managersSection()).toContain(
      "or `systemctl` is no longer found, the script refuses instead of writing a `KillMode=mixed` unit",
    );
  });

  test("G1: install script anchors the second check between registration and the unit write", () => {
    const src = readFileSync(resolve(REPO, "packages/remote/src/server/install-script.ts"), "utf8");
    const reg = src.indexOf('echo "llamactl install-agent: $NODE_NAME registered."');
    const re = src.indexOf(
      'mkdir -p "$(dirname "$UNIT_PATH")"${killModeRecheckBlock(killMode, opts.cgroupRoot)}',
    );
    const cat = src.indexOf('cat > "$UNIT_PATH"');
    expect(reg).toBeGreaterThanOrEqual(0);
    expect(re).toBeGreaterThanOrEqual(0);
    expect(cat).toBeGreaterThanOrEqual(0);
    expect(reg < re && re < cat).toBe(true);
    expect(src).toContain("recheck: true");
  });

  test("G2: service template has the missing-systemctl re-read refusal branch", () => {
    const src = readFileSync(
      resolve(REPO, "packages/remote/src/server/service-templates.ts"),
      "utf8",
    );
    expect(src).toContain("could not re-read $LLAMACTL_KM_UNIT from systemd");
    expect(src).toContain('couldNotReReadBranch("elif", "  ")');
    expect(src).toContain("exit 1");
  });
});
