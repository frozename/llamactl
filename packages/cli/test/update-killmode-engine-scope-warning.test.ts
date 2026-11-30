// KillMode=mixed is engine-safe only when the agent launches engines into
// their own scopes; the updater must say when the agent unit disables that.
import { describe, expect, test } from "bun:test";

import { runUpdate } from "../src/commands/update/index.js";
import {
  AGENT_UNIT,
  CONTROLLER_UNIT,
  ENV_FILE,
  fakeDeps,
  makeWorld,
  type World,
} from "./update-fakes.js";

const AGENT_ENV_FILE = "/srv/agent.env";
const CONTROLLER_ENV_FILE = "/srv/controller.env";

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
): Promise<{ code: number; report: Report; log: string }> {
  const { deps, out } = fakeDeps(w);
  const code = await runUpdate([...args, "--json"], deps);
  return {
    code,
    report: JSON.parse(out.stdout) as Report,
    log: `${out.log.join("\n")}\n${out.stderr}`,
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

function controllerScopeWorld(w: World, killMode: string, scope: string | null): World {
  const controller = w.units.get(CONTROLLER_UNIT);
  if (controller !== undefined) {
    controller.killMode = killMode;
    controller.environmentFile = CONTROLLER_ENV_FILE;
  }
  copySharedEnv(w, CONTROLLER_ENV_FILE, scope);
  return w;
}

/** A worker node: the controller unit is installed but not running locally. */
function agentOnlyWorld(): World {
  const w = makeWorld();
  const controller = w.units.get(CONTROLLER_UNIT);
  if (controller !== undefined) controller.active = false;
  return w;
}

function engineScopeWarnings(report: Report, killMode: string): string[] {
  return report.warnings.filter(
    (warning) =>
      warning.includes(AGENT_UNIT) &&
      warning.includes(`KillMode=${killMode}`) &&
      warning.includes("LLAMACTL_ENGINE_SCOPE=off"),
  );
}

function expectOneEngineScopeWarning(report: Report, killMode: string): void {
  expect(engineScopeWarnings(report, killMode)).toHaveLength(1);
}

function expectNoEngineScopeWarning(report: Report): void {
  expect(report.warnings.filter((warning) => warning.includes("LLAMACTL_ENGINE_SCOPE"))).toEqual(
    [],
  );
}

describe("update engine-scope warning for KillMode=mixed agent units", () => {
  test("W1: --apply warns when the agent uses KillMode=mixed with engine scopes off", async () => {
    const w = agentScopeWorld(makeWorld(), "mixed", "off");

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expect(report.refusals.filter((refusal) => refusal.includes("KillMode"))).toEqual([]);
    expect(w.events).toContain(`restart ${AGENT_UNIT}`);
    expectOneEngineScopeWarning(report, "mixed");
  });

  test("W2: --apply names KillMode=control-group in the engine-scope warning", async () => {
    const w = agentScopeWorld(makeWorld(), "control-group", "off");

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expect(report.refusals.filter((refusal) => refusal.includes("KillMode"))).toEqual([]);
    expect(w.events).toContain(`restart ${AGENT_UNIT}`);
    expectOneEngineScopeWarning(report, "control-group");
  });

  test("W3: --check reports the same warning without changing anything", async () => {
    const w = agentScopeWorld(makeWorld(), "mixed", "off");

    const { code, report } = await run(w, ["--check"]);

    expect(code).toBe(0);
    expect(report.result).toBe("check");
    expect(w.events).toEqual([]);
    expectOneEngineScopeWarning(report, "mixed");
  });

  test("W4: --apply --agent-only reports the warning for the agent unit", async () => {
    const w = agentScopeWorld(agentOnlyWorld(), "mixed", "off");

    const { code, report } = await run(w, ["--apply", "--agent-only"]);

    expect(code).toBe(0);
    expect(report.refusals.filter((refusal) => refusal.includes("KillMode"))).toEqual([]);
    expect(w.events).toContain(`restart ${AGENT_UNIT}`);
    expectOneEngineScopeWarning(report, "mixed");
  });
});

describe("update engine-scope warning boundaries", () => {
  test("G1: KillMode=process with engine scopes off is quiet", async () => {
    const w = agentScopeWorld(makeWorld(), "process", "off");

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expectNoEngineScopeWarning(report);
  });

  test("G2: KillMode=mixed with LLAMACTL_ENGINE_SCOPE=require is quiet", async () => {
    const w = agentScopeWorld(makeWorld(), "mixed", "require");

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expectNoEngineScopeWarning(report);
  });

  test("G2: KillMode=mixed with LLAMACTL_ENGINE_SCOPE unset is quiet", async () => {
    const w = agentScopeWorld(makeWorld(), "mixed", null);

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expectNoEngineScopeWarning(report);
  });

  test("G3: the engine-scope match is exactly lowercase off", async () => {
    const w = agentScopeWorld(makeWorld(), "mixed", "OFF");

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expectNoEngineScopeWarning(report);
  });

  for (const agentScope of [null, "on"] as const) {
    test(`G4: the controller unit's engine-scope setting is ignored (agent scope ${agentScope ?? "unset"})`, async () => {
      // The agent is KillMode=mixed, so only its own LLAMACTL_ENGINE_SCOPE
      // keeps this quiet; off appears solely in the controller environment.
      const w = controllerScopeWorld(
        agentScopeWorld(makeWorld(), "mixed", agentScope),
        "mixed",
        "off",
      );
      expect(w.files.get(AGENT_ENV_FILE)).not.toContain("LLAMACTL_ENGINE_SCOPE=off");
      expect(w.files.get(CONTROLLER_ENV_FILE)).toContain("LLAMACTL_ENGINE_SCOPE=off");

      const { code, report } = await run(w, ["--check"]);

      expect(code).toBe(0);
      expectNoEngineScopeWarning(report);
    });
  }
});
