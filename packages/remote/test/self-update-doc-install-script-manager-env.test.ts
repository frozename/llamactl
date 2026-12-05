// Part of #806: docs/self-update.md describes the install script's manager environment, specifier and continuation checks
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { readFileSync } from "../src/safe-fs.js";
import { renderSystemdKillModeGuard } from "../src/server/service-templates.js";

const REPO = resolve(import.meta.dir, "../../..");
const doc = readFileSync(resolve(REPO, "docs/self-update.md"), "utf8");

function section(): string {
  const start = doc.indexOf("## Service managers");
  const end = doc.indexOf("## Configuration");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThanOrEqual(0);
  return doc.slice(start, end).replaceAll(/\s+/g, " ");
}

describe("docs/self-update.md install-script guard", () => {
  test("D1: documents the manager environment read and refusal", () => {
    expect(section()).toContain(
      "the first check also reads `systemctl --user show-environment` and refuses when the systemd user manager environment sets `LLAMACTL_ENGINE_SCOPE=off`",
    );
    expect(section()).toContain(
      "no drop-in `Environment=` or `EnvironmentFile=` setting assigns it",
    );
  });

  test("D2: documents fail-closed manager reads and the empty-reset fallback", () => {
    expect(section()).toContain(
      "the script refuses when `systemctl --user show-environment` fails",
    );
    expect(section()).toContain("An empty drop-in `Environment=` falls back to the manager value");
  });

  test("D3: documents divergence from install-systemd and the first-check-only scope", () => {
    expect(section()).toContain(
      "Unlike `agent install-systemd`, it skips this read when `systemctl --user show` fails for the unit, and the re-check right before the unit write does not repeat it",
    );
  });

  test("D4: documents EnvironmentFile specifier expansion", () => {
    expect(section()).toContain(
      "it expands `%h`, `%u`, `%U`, `%t` and `%%` in the path, with `%i` and `%I` expanding to nothing",
    );
    expect(section()).toContain(
      "refuses a path with any other specifier or one it cannot resolve, such as `%t` without `XDG_RUNTIME_DIR`",
    );
  });

  test("D5: documents drop-in line continuations", () => {
    expect(section()).toContain(
      "The script joins drop-in lines continued with a trailing backslash before it reads them",
    );
  });

  test("D6: places the manager-environment sentence inside the install-script paragraph", () => {
    const text = section();
    const managerIndex = text.indexOf(
      "the first check also reads `systemctl --user show-environment` and refuses when the systemd user manager environment sets `LLAMACTL_ENGINE_SCOPE=off`",
    );
    const skipIndex = text.indexOf("it skips a file it cannot read, like `agent install-systemd`.");
    const refusalIndex = text.indexOf("A refusal at that second check leaves the node registered");

    expect(skipIndex).toBeGreaterThanOrEqual(0);
    expect(refusalIndex).toBeGreaterThanOrEqual(0);
    expect(managerIndex).toBeGreaterThan(skipIndex);
    expect(managerIndex).toBeLessThan(refusalIndex);
  });
});

describe("install-script guard source tie-in", () => {
  test("T1: first check renders the manager environment guard", () => {
    const first = renderSystemdKillModeGuard({ unitName: "llamactl-agent.service" });

    expect(first).toContain("systemctl --user show-environment");
    expect(first).toContain("systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE");
    expect(first).toContain("cannot read the systemd user manager environment");
    expect(first).toContain('if [ "$KM_SHOW_OK" = 1 ]; then');
    expect(first).toContain("cannot resolve the systemd specifiers in EnvironmentFile");
  });

  test("T2: re-check omits the manager environment read", () => {
    const recheck = renderSystemdKillModeGuard({
      unitName: "llamactl-agent.service",
      recheck: true,
    });

    expect(recheck).not.toContain("show-environment");
  });

  test("T3: first check renders empty template specifiers and runtime-dir expansion", () => {
    const first = renderSystemdKillModeGuard({ unitName: "llamactl-agent.service" });

    expect(first).toContain("i|I) ;;");
    expect(first).toContain("XDG_RUNTIME_DIR");
  });
});
