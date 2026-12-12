// Part of #806: llamactl update warns when the systemd user manager environment disables engine scopes for a mixed agent unit
import { describe, expect, test } from "bun:test";

import type { ExecFn, ExecResult } from "../src/commands/update/deps.js";

import { runUpdate } from "../src/commands/update/index.js";
import {
  AGENT_UNIT,
  CONTROLLER_UNIT,
  ENV_FILE,
  fakeDeps,
  fakeExec,
  makeWorld,
  type World,
} from "./update-fakes.js";

const AGENT_ENV_FILE = "/srv/agent.env";

interface Report {
  result: string;
  refusals: string[];
  warnings: string[];
  steps: { step: string; ok: boolean; detail: string; warnings: string[] }[];
  rollbackSteps: { step: string; ok: boolean; detail: string; warnings: string[] }[];
  finalStart: { step: string; ok: boolean; detail: string } | null;
  error: string | null;
}

async function run(
  w: World,
  args: string[],
  managerEnv: ExecResult = {
    code: 0,
    stdout: "HOME=/home/u\nLANG=C.UTF-8\nLLAMACTL_ENGINE_SCOPE=off\nPATH=/usr/bin\n",
    stderr: "",
  },
): Promise<{
  code: number;
  report: Report;
  log: string;
  showEnvironmentCalls: string[][];
}> {
  const showEnvironmentCalls: string[][] = [];
  const baseExec = fakeExec(w);
  const exec: ExecFn = (argv, opts) => {
    if (
      argv.length === 3 &&
      argv[0] === "systemctl" &&
      argv[1] === "--user" &&
      argv[2] === "show-environment"
    ) {
      showEnvironmentCalls.push([...argv]);
      return Promise.resolve(managerEnv);
    }
    return baseExec(argv, opts);
  };
  const { deps, out } = fakeDeps(w, { exec });
  const code = await runUpdate([...args, "--json"], deps);
  return {
    code,
    report: JSON.parse(out.stdout) as Report,
    log: `${out.log.join("\n")}\n${out.stderr}`,
    showEnvironmentCalls,
  };
}

function copySharedEnv(w: World, path: string, scope: string | null): void {
  const shared = w.files.get(ENV_FILE) ?? "";
  const scopeLine = scope === null ? "" : `LLAMACTL_ENGINE_SCOPE=${scope}\n`;
  w.files.set(path, `${shared}${scopeLine}`);
}

function agentScopeWorld(w: World, killMode: string, scope: string | null): World {
  const agent = w.units.get(AGENT_UNIT);
  if (agent !== undefined) {
    agent.killMode = killMode;
    agent.environmentFile = AGENT_ENV_FILE;
  }
  copySharedEnv(w, AGENT_ENV_FILE, scope);
  return w;
}

/** A worker node: the controller unit is installed but not running locally. */
function agentOnlyWorld(): World {
  const w = makeWorld();
  const controller = w.units.get(CONTROLLER_UNIT);
  if (controller !== undefined) controller.active = false;
  return w;
}

function managerScopeWarnings(report: Report): string[] {
  return report.warnings.filter(
    (warning) =>
      warning.includes(AGENT_UNIT) &&
      warning.includes("LLAMACTL_ENGINE_SCOPE=off") &&
      warning.includes("show-environment"),
  );
}

function scopeWarnings(report: Report): string[] {
  return report.warnings.filter((warning) => warning.includes("LLAMACTL_ENGINE_SCOPE"));
}

function expectNoScopeWarning(report: Report): void {
  expect(scopeWarnings(report)).toEqual([]);
}

function launchdWorld(): World {
  const w = makeWorld({ platform: "darwin", launchd: true });
  const controller = w.units.get(CONTROLLER_UNIT);
  const agent = w.units.get(AGENT_UNIT);
  w.units.clear();
  if (controller !== undefined) {
    w.units.set("com.llamactl.controller", {
      ...controller,
      plistPath: "/Users/u/Library/LaunchAgents/com.llamactl.controller.plist",
    });
  }
  if (agent !== undefined) {
    w.units.set("com.llamactl.agent", {
      ...agent,
      plistPath: "/Users/u/Library/LaunchAgents/com.llamactl.agent.plist",
    });
  }
  return w;
}

describe("update manager-environment engine-scope warning", () => {
  test("M1: --check warns when the manager environment disables engine scopes", async () => {
    const w = agentScopeWorld(makeWorld(), "mixed", null);

    const { code, report } = await run(w, ["--check"]);

    expect(code).toBe(0);
    expect(report.refusals.filter((refusal) => refusal.includes("KillMode"))).toEqual([]);
    const warnings = managerScopeWarnings(report);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!).toContain("KillMode=mixed");
    expect(warnings[0]!).toContain("systemd user manager environment");
    expect(warnings[0]!).toContain("systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE");
  });

  test("M2: --apply names KillMode=control-group in the manager warning", async () => {
    const w = agentScopeWorld(makeWorld(), "control-group", null);

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expect(w.events).toContain(`restart ${AGENT_UNIT}`);
    const warnings = managerScopeWarnings(report);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!).toContain("KillMode=control-group");
  });

  test("M3: --apply --agent-only warns for the agent unit", async () => {
    const w = agentScopeWorld(agentOnlyWorld(), "mixed", null);

    const { code, report } = await run(w, ["--apply", "--agent-only"]);

    expect(code).toBe(0);
    expect(managerScopeWarnings(report)).toHaveLength(1);
  });

  test("M4: the last duplicate manager value wins", async () => {
    const w = agentScopeWorld(makeWorld(), "mixed", null);
    const managerEnv: ExecResult = {
      code: 0,
      stdout: "HOME=/home/u\nLLAMACTL_ENGINE_SCOPE=on\nLLAMACTL_ENGINE_SCOPE=off\nPATH=/usr/bin\n",
      stderr: "",
    };

    const { code, report } = await run(w, ["--check"], managerEnv);

    expect(code).toBe(0);
    expect(managerScopeWarnings(report)).toHaveLength(1);
  });
});

describe("update manager-environment engine-scope warning boundaries", () => {
  test("G1: the unit's own LLAMACTL_ENGINE_SCOPE wins without reading the manager", async () => {
    const w = agentScopeWorld(makeWorld(), "mixed", "on");

    const { code, report, showEnvironmentCalls } = await run(w, ["--check"]);

    expect(code).toBe(0);
    expectNoScopeWarning(report);
    expect(showEnvironmentCalls).toEqual([]);
  });

  test("G2: KillMode=process is quiet and never reads the manager", async () => {
    const w = agentScopeWorld(makeWorld(), "process", null);

    const { code, report, showEnvironmentCalls } = await run(w, ["--check"]);

    expect(code).toBe(0);
    expectNoScopeWarning(report);
    expect(showEnvironmentCalls).toEqual([]);
  });

  for (const value of ["OFF", " off", "off ", "require"] as const) {
    test(`G3: manager value ${JSON.stringify(value)} is not an exact off`, async () => {
      const w = agentScopeWorld(makeWorld(), "mixed", null);
      const managerEnv: ExecResult = {
        code: 0,
        stdout: `HOME=/home/u\nLLAMACTL_ENGINE_SCOPE=${value}\nPATH=/usr/bin\n`,
        stderr: "",
      };

      const { code, report } = await run(w, ["--check"], managerEnv);

      expect(code).toBe(0);
      expectNoScopeWarning(report);
    });
  }

  test("G4: an unreadable manager environment stays silent", async () => {
    const w = agentScopeWorld(makeWorld(), "mixed", null);
    const managerEnv: ExecResult = {
      code: 1,
      stdout: "",
      stderr: "Failed to connect to bus",
    };

    const { code, report } = await run(w, ["--apply"], managerEnv);

    expect(code).toBe(0);
    expect(w.events).toContain(`restart ${AGENT_UNIT}`);
    expectNoScopeWarning(report);
  });

  test("G5: the unit's explicit off keeps the existing warning and skips the manager", async () => {
    const w = agentScopeWorld(makeWorld(), "mixed", "off");
    const managerEnv: ExecResult = {
      code: 0,
      stdout: "HOME=/home/u\nLLAMACTL_ENGINE_SCOPE=on\nPATH=/usr/bin\n",
      stderr: "",
    };

    const { code, report, showEnvironmentCalls } = await run(w, ["--check"], managerEnv);

    expect(code).toBe(0);
    expect(scopeWarnings(report)).toHaveLength(1);
    expect(scopeWarnings(report)[0]!).toContain(
      "but its environment sets LLAMACTL_ENGINE_SCOPE=off",
    );
    expect(showEnvironmentCalls).toEqual([]);
  });

  test("G6: launchd never reads the systemd manager environment", async () => {
    const w = launchdWorld();

    const { report, showEnvironmentCalls } = await run(w, ["--check"]);

    expectNoScopeWarning(report);
    expect(showEnvironmentCalls).toEqual([]);
  });

  test("G7: the controller unit is ignored even when it is mixed", async () => {
    const w = agentScopeWorld(makeWorld(), "process", null);
    const controller = w.units.get(CONTROLLER_UNIT);
    if (controller !== undefined) controller.killMode = "mixed";

    const { report } = await run(w, ["--check"]);

    expectNoScopeWarning(report);
  });
});
