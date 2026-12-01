// Part of #806: docs/self-update.md describes the update warning for a mixed-KillMode agent unit with engine scopes off
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { killsChildren, type ServiceInfo } from "../src/commands/update/services.js";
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

function unit(killMode: string | null): ServiceInfo {
  return {
    role: "agent",
    name: "llamactl-agent.service",
    explicit: false,
    loaded: true,
    active: true,
    pid: 100,
    argv: [],
    cgroup: "/user.slice/x/llamactl-agent.service",
    killMode,
    cgroupProcs: [100],
    env: {},
    stdoutPath: null,
    stderrPath: null,
    journal: false,
    plistPath: null,
  };
}

describe("docs/self-update.md engine-scope KillMode warning", () => {
  test("documents the advisory warning for an agent unit with scopes off", () => {
    expect(managersSection()).toContain(
      "`--check` and `--apply` warn, without refusing, when the agent unit has `KillMode=mixed` or `KillMode=control-group`",
    );
    expect(managersSection()).toContain("sets `LLAMACTL_ENGINE_SCOPE=off`");
    expect(managersSection()).toContain("its next stop or restart would kill them");
  });

  test("documents --agent-only coverage and the exact off spelling", () => {
    expect(managersSection()).toContain("including `--agent-only`");
    expect(managersSection()).toContain("only exactly `off`");
    const session = readFileSync(
      resolve(REPO, "packages/cli/src/commands/update/session.ts"),
      "utf8",
    );
    expect(session).toContain('agent.env["LLAMACTL_ENGINE_SCOPE"] !== "off"');
    expect(session).toContain("but its environment sets LLAMACTL_ENGINE_SCOPE=off");
    expect(session).toContain("...engineScopeKillModeWarnings(services)");
  });

  test("documents the controller scope exemption and pins the KillMode list", () => {
    expect(managersSection()).toContain("the controller unit's `LLAMACTL_ENGINE_SCOPE` is ignored");
    expect(killsChildren(unit("mixed"))).toBe(true);
    expect(killsChildren(unit("control-group"))).toBe(true);
    expect(killsChildren(unit("process"))).toBe(false);
    expect(killsChildren(unit("none"))).toBe(false);
    expect(killsChildren(unit(null))).toBe(false);
  });

  test("does not document the unmerged controller-unit warning", () => {
    expect(managersSection()).not.toContain("controller unit has `KillMode=mixed`");
  });
});
