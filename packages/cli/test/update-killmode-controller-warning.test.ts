// A controller whose KillMode can reap future children needs an advisory even
// when its cgroup is momentarily clean enough for the update to proceed.
import { describe, expect, test } from "bun:test";

import { runUpdate } from "../src/commands/update/index.js";
import {
  AGENT_UNIT,
  CONTROLLER_UNIT,
  fakeDeps,
  makeWorld,
  UNIT_CGROUP,
  type World,
} from "./update-fakes.js";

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

function controllerKillModeWorld(killMode: string): World {
  const w = makeWorld();
  const controller = w.units.get(CONTROLLER_UNIT);
  if (controller !== undefined) controller.killMode = killMode;
  w.files.set(`/sys/fs/cgroup${UNIT_CGROUP}/${CONTROLLER_UNIT}/cgroup.procs`, "1001\n");
  return w;
}

function controllerKillModeWarnings(report: Report, killMode: string): string[] {
  return report.warnings.filter(
    (warning) =>
      warning.includes(CONTROLLER_UNIT) &&
      warning.includes(`KillMode=${killMode}`) &&
      warning.includes("KillMode=process"),
  );
}

function expectControllerRestarted(w: World): void {
  expect(
    w.events.some(
      (event) => event === `stop ${CONTROLLER_UNIT}` || event === `restart ${CONTROLLER_UNIT}`,
    ),
  ).toBe(true);
}

function expectNoKillModeRefusal(report: Report): void {
  expect(report.refusals.filter((refusal) => refusal.includes("KillMode"))).toEqual([]);
}

function controllerWarnings(report: Report): string[] {
  return report.warnings.filter(
    (warning) => warning.includes(CONTROLLER_UNIT) && warning.includes("KillMode="),
  );
}

describe("update controller KillMode warning", () => {
  test("W1: --apply warns when the controller uses KillMode=mixed", async () => {
    const w = controllerKillModeWorld("mixed");

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expectNoKillModeRefusal(report);
    expectControllerRestarted(w);
    expect(controllerKillModeWarnings(report, "mixed")).toHaveLength(1);
  });

  test("W2: --apply names KillMode=control-group in the controller warning", async () => {
    const w = controllerKillModeWorld("control-group");

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expectNoKillModeRefusal(report);
    expectControllerRestarted(w);
    expect(controllerKillModeWarnings(report, "control-group")).toHaveLength(1);
  });

  test("W3: --check reports the controller warning without changing anything", async () => {
    const w = controllerKillModeWorld("mixed");

    const { code, report } = await run(w, ["--check"]);

    expect(code).toBe(0);
    expect(report.result).toBe("check");
    expect(w.events).toEqual([]);
    expect(controllerKillModeWarnings(report, "mixed")).toHaveLength(1);
  });
});

describe("update controller KillMode warning boundaries", () => {
  test("G1: the controller at KillMode=process is quiet", async () => {
    const w = controllerKillModeWorld("process");

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expect(controllerWarnings(report)).toEqual([]);
  });

  test("G2: a mixed-KillMode agent does not produce a controller warning", async () => {
    const w = makeWorld();
    const agent = w.units.get(AGENT_UNIT);
    if (agent !== undefined) agent.killMode = "mixed";

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expect(controllerWarnings(report)).toEqual([]);
  });

  test("G3: controller warnings do not mention LLAMACTL_ENGINE_SCOPE", async () => {
    const w = controllerKillModeWorld("mixed");

    const { report } = await run(w, ["--apply"]);

    for (const warning of report.warnings.filter((entry) => entry.includes(CONTROLLER_UNIT))) {
      expect(warning).not.toContain("LLAMACTL_ENGINE_SCOPE");
    }
  });

  test("G4: a process in the controller cgroup is still a refusal", async () => {
    const w = makeWorld();
    const controller = w.units.get(CONTROLLER_UNIT);
    if (controller !== undefined) controller.killMode = "mixed";

    const { code, report } = await run(w, ["--apply"]);

    expect(code).not.toBe(0);
    expect(
      report.refusals.some((refusal) =>
        refusal.includes(
          `${CONTROLLER_UNIT} has KillMode=mixed and 1 other process(es) in its cgroup`,
        ),
      ),
    ).toBe(true);
  });
});
