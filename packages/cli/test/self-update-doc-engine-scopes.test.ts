// Part of #806: docs/self-update.md describes engine scopes and KillMode=mixed for the agent unit
import { ENGINE_SCOPE_SLICE, scopeUnitBase } from "@llamactl/core/engines/scope";
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { INSTALL_SYSTEMD_USAGE } from "../src/commands/agent-install/systemd.js";
import { killModeProblem, type ServiceInfo } from "../src/commands/update/services.js";
import { readFileSync } from "../src/safe-fs.js";

const REPO = resolve(import.meta.dir, "../../..");
const doc = readFileSync(resolve(REPO, "docs/self-update.md"), "utf8");

function section(): string {
  const start = doc.indexOf("## Service managers");
  const end = doc.indexOf("## Configuration");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThanOrEqual(0);
  return doc.slice(start, end).replaceAll(/\s+/g, " ");
}

function unit(procs: number[] | null): ServiceInfo {
  return {
    role: "agent",
    name: "llamactl-agent.service",
    explicit: false,
    loaded: true,
    active: true,
    pid: 100,
    argv: [],
    cgroup: "/user.slice/x/llamactl-agent.service",
    killMode: "mixed",
    cgroupProcs: procs,
    env: {},
    stdoutPath: null,
    stderrPath: null,
    journal: false,
    plistPath: null,
  };
}

describe("docs/self-update.md engine scopes", () => {
  test("names the systemd scope the agent launches engines into", () => {
    expect(section()).toContain("systemd-run --user --scope");
    expect(section()).toContain(`\`${ENGINE_SCOPE_SLICE}\``);
    expect(section()).toContain("`llamactl-engine-<workload>-<12 hex>.scope`");
    expect(section()).toContain("ModelHost and ModelRun engine");
    expect(scopeUnitBase("w", "0".repeat(12)).startsWith("llamactl-engine-")).toBe(true);
  });

  test("documents LLAMACTL_ENGINE_SCOPE off and require", () => {
    expect(section()).toContain("`LLAMACTL_ENGINE_SCOPE=off`");
    expect(section()).toContain("`LLAMACTL_ENGINE_SCOPE=require`");
    expect(section()).toContain("instead of falling back to a direct spawn");
    const agent = readFileSync(resolve(REPO, "packages/cli/src/commands/agent.ts"), "utf8");
    expect(agent).toContain(`value === "require"`);
    expect(agent).toContain(`value === "off"`);
  });

  test("keeps KillMode=process for the controller unit but lets the agent unit run KillMode=mixed", () => {
    expect(section()).toContain("so the controller unit needs `KillMode=process`");
    expect(section()).not.toContain("The same holds for the agent unit.");
    expect(section()).toContain("the agent unit can run `KillMode=mixed`");
    expect(section()).toContain(
      "a unit whose cgroup holds only its main process is stopped and restarted normally",
    );
    expect(section()).toContain("falls back to a direct spawn inside the agent cgroup");
    expect(section()).not.toContain(
      "Unless scopes are off, the agent unit's cgroup holds only its main process",
    );
    expect(killModeProblem(unit([100]))).toBeNull();
    expect(killModeProblem(unit([100, 200]))).toContain("pid 200");
    const server = readFileSync(resolve(REPO, "packages/core/src/server.ts"), "utf8");
    expect(server).toContain(
      "if (required) return { refused: scopeRequiredRefusal(resolved.reason) };",
    );
  });

  test("documents both KillMode=mixed install opt-ins and that the default stays process", () => {
    expect(section()).toContain("New agent units still default to `KillMode=process`");
    expect(section()).toContain("`llamactl agent install-systemd --kill-mode=mixed`");
    expect(section()).toContain("`--scope=system`");
    expect(section()).toContain("`install-agent.sh?token=<token>&killMode=mixed`");
    expect(INSTALL_SYSTEMD_USAGE).toContain("--kill-mode=process|mixed");
    expect(INSTALL_SYSTEMD_USAGE).toContain("default: process");
    const installScript = readFileSync(
      resolve(REPO, "packages/remote/src/server/install-script.ts"),
      "utf8",
    );
    expect(installScript).toContain(`url.searchParams.get("killMode")`);
  });
});
