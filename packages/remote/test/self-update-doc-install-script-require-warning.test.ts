// Part of #806: docs/self-update.md describes the install script's not-require engine-scope warning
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

// The install-script paragraph alone, so text the install-systemd paragraph
// already carries cannot satisfy an assertion about the script.
function installScriptParagraph(): string {
  const text = section();
  const start = text.indexOf("On hosts set up with the install script");
  const end = text.indexOf("A refusal at that second check");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

describe("docs/self-update.md install-script not-require warning", () => {
  test("W1: documents the non-refusing warning unless the resolved scope is require", () => {
    expect(installScriptParagraph()).toContain(
      "Once the first check's refusals pass, the script warns on stderr, without refusing, unless the `LLAMACTL_ENGINE_SCOPE` value it resolves is exactly `require`",
    );

    const first = renderSystemdKillModeGuard({ unitName: "llamactl-agent.service" });
    expect(first).toContain(
      "llamactl install-agent: warning: KillMode=mixed with LLAMACTL_ENGINE_SCOPE",
    );
    expect(first).toContain('if [ "$KM_WSCOPE" != "require" ]; then');
  });

  test("W2: documents the precedence order and how the warning names the source", () => {
    expect(installScriptParagraph()).toContain(
      "a drop-in's `EnvironmentFile=` file wins over a drop-in `Environment=` setting, which wins over the systemd user manager environment",
    );
    expect(installScriptParagraph()).toContain(
      "the warning names where the value came from, or says it is unset",
    );

    const first = renderSystemdKillModeGuard({ unitName: "llamactl-agent.service" });
    expect(first).toContain("set by EnvironmentFile $KM_FSCOPE_FILE from drop-in $KM_FSCOPE_FROM");
    expect(first).toContain("set by drop-in $KM_SCOPE_FROM");
    expect(first).toContain("set by systemd user manager environment");
    expect(first).toContain('KM_WSTATE="unset"');
  });

  test("W3: documents the fresh-node loaded-unit limitation", () => {
    expect(installScriptParagraph()).toContain(
      "It reads drop-ins only for a unit systemd has already loaded, so on a fresh node it warns even when a drop-in already sets `Environment=LLAMACTL_ENGINE_SCOPE=require`",
    );
  });

  test("W4: documents the require setting and drop-in example", () => {
    expect(installScriptParagraph()).toContain(
      "set `LLAMACTL_ENGINE_SCOPE=require`, for example with `Environment=LLAMACTL_ENGINE_SCOPE=require` in a `llamactl-agent.service` drop-in",
    );

    const first = renderSystemdKillModeGuard({ unitName: "llamactl-agent.service" });
    expect(first).toContain(
      "Environment=LLAMACTL_ENGINE_SCOPE=require in a llamactl-agent.service drop-in",
    );
  });

  test("W5: documents the systemctl-show skip and first-check-only rendering", () => {
    expect(installScriptParagraph()).toContain(
      "The warning is skipped when `systemctl --user show` fails for the unit, and the re-check right before the unit write does not repeat it",
    );

    const recheck = renderSystemdKillModeGuard({
      unitName: "llamactl-agent.service",
      recheck: true,
    });
    expect(recheck).not.toContain("llamactl install-agent: warning:");
  });

  test("W6: places the warning documentation in the install-script paragraph", () => {
    const text = section();
    const warningIndex = text.indexOf("Once the first check's refusals pass, the script warns");
    const skipIndex = text.indexOf(
      "it skips this read when `systemctl --user show` fails for the unit",
    );
    const refusalIndex = text.indexOf("A refusal at that second check leaves the node registered");

    expect(skipIndex).toBeGreaterThanOrEqual(0);
    expect(refusalIndex).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBeGreaterThan(skipIndex);
    expect(warningIndex).toBeLessThan(refusalIndex);
  });
});
