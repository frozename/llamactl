// KillMode guards must be re-checked at the moment a unit is stopped or
// restarted: a model engine can join the unit's cgroup after the preflight.
import { describe, expect, test } from "bun:test";

import type { UpdateDeps } from "../src/commands/update/deps.js";

import { runUpdate } from "../src/commands/update/index.js";
import {
  AGENT_UNIT,
  CONTROLLER_UNIT,
  defaultControllerStart,
  ENV_FILE,
  fakeDeps,
  fakeExec,
  makeWorld,
  UNIT_CGROUP,
  type World,
} from "./update-fakes.js";

interface Report {
  result: string;
  refusals: string[];
  steps: { step: string; ok: boolean; detail: string; warnings: string[] }[];
  rollbackSteps: { step: string; ok: boolean; detail: string; warnings: string[] }[];
  finalStart: { step: string; ok: boolean; detail: string } | null;
  error: string | null;
}

async function run(
  w: World,
  args: string[],
  over: Partial<UpdateDeps> = {},
): Promise<{ code: number; report: Report; log: string }> {
  const { deps, out } = fakeDeps(w, over);
  const code = await runUpdate([...args, "--json"], deps);
  return {
    code,
    report: JSON.parse(out.stdout) as Report,
    log: `${out.log.join("\n")}\n${out.stderr}`,
  };
}

const LOCK = "/h/.heavy.lock";

function withHeavyLock(w: World): World {
  const env = w.files.get(ENV_FILE) ?? "";
  w.files.set(ENV_FILE, `${env}LLAMACTL_UPDATE_HEAVY_LOCK=${LOCK}\n`);
  return w;
}

const procsPath = (unit: string): string => `/sys/fs/cgroup${UNIT_CGROUP}/${unit}/cgroup.procs`;

const ENGINES_SCOPE =
  "0::/user.slice/user-1000.slice/user@1000.service/llamactl-engines.slice/llamactl-engine-seat.scope\n";

/** An exec whose `systemctl show <unit>` fails once `broken.on` is set. */
function flakyShow(
  w: World,
  unit: string,
  broken: { on: boolean },
): NonNullable<UpdateDeps["exec"]> {
  const real = fakeExec(w);
  return (argv, opts) => {
    if (broken.on && argv[0] === "systemctl" && argv.includes("show") && argv.includes(unit)) {
      return Promise.resolve({ code: 1, stdout: "", stderr: "Failed to connect to bus" });
    }
    return real(argv, opts);
  };
}

describe("KillMode re-checks during update", () => {
  test("agent restart re-checks the cgroup under KillMode=mixed", async () => {
    const w = makeWorld();
    const agent = w.units.get(AGENT_UNIT);
    if (agent !== undefined) agent.killMode = "mixed";
    w.onControllerStart = (x): void => {
      defaultControllerStart(x);
      x.files.set(procsPath(AGENT_UNIT), "1002\n7777\n");
    };

    const { code, report } = await run(w, ["--apply"]);

    expect(w.events).not.toContain(`restart ${AGENT_UNIT}`);
    const step = report.steps.find((s) => s.step === "restart-agent");
    expect(step?.ok).toBe(false);
    expect(step?.detail ?? "").toContain("KillMode=mixed");
    expect(step?.detail ?? "").toContain("7777");
    expect(code).not.toBe(0);
  });

  test("controller stop re-checks the cgroup after the heavy-job lock wait", async () => {
    const w = withHeavyLock(makeWorld());
    const controller = w.units.get(CONTROLLER_UNIT);
    if (controller !== undefined) controller.killMode = "mixed";
    w.files.set(
      "/proc/2039339/cgroup",
      "0::/user.slice/user-1000.slice/user@1000.service/llamactl-engines.slice/llamactl-engine-seat.scope\n",
    );
    w.files.set(procsPath(CONTROLLER_UNIT), "1001\n");

    const { report } = await run(w, ["--apply"], {
      acquireLock: () => {
        w.files.set(procsPath(CONTROLLER_UNIT), "1001\n8888\n");
        return Promise.resolve({ release: () => undefined });
      },
    });

    expect(w.events).not.toContain(`stop ${CONTROLLER_UNIT}`);
    const step = report.steps.find((s) => s.step === "stop-controller");
    expect(step?.ok).toBe(false);
    expect(step?.detail ?? "").toContain("KillMode=mixed");
    expect(step?.detail ?? "").toContain("8888");
    expect(w.units.get(CONTROLLER_UNIT)?.active).toBe(true);
  });

  test("an unreadable cgroup at restart time falls back to the pid-file hosts", async () => {
    const w = makeWorld();
    const agent = w.units.get(AGENT_UNIT);
    if (agent !== undefined) agent.killMode = "mixed";
    w.onControllerStart = (x): void => {
      defaultControllerStart(x);
      x.files.delete(procsPath(AGENT_UNIT));
      x.files.set("/proc/2039339/cgroup", `0::${UNIT_CGROUP}/${AGENT_UNIT}\n`);
    };

    const { report } = await run(w, ["--apply"]);

    expect(w.events).not.toContain(`restart ${AGENT_UNIT}`);
    const step = report.steps.find((s) => s.step === "restart-agent");
    expect(step?.ok).toBe(false);
    expect(step?.detail ?? "").toContain("stopping it would kill seat (pid 2039339)");
  });

  test("an agent cgroup with only the main process still restarts under KillMode=mixed", async () => {
    const w = makeWorld();
    const agent = w.units.get(AGENT_UNIT);
    if (agent !== undefined) agent.killMode = "mixed";

    const { code } = await run(w, ["--apply"]);

    expect(code).toBe(0);
    expect(w.events).toContain(`restart ${AGENT_UNIT}`);
  });

  test("an unreadable agent cgroup with the seat outside the unit still restarts", async () => {
    const w = makeWorld();
    const agent = w.units.get(AGENT_UNIT);
    if (agent !== undefined) agent.killMode = "mixed";
    w.onControllerStart = (x): void => {
      defaultControllerStart(x);
      x.files.delete(procsPath(AGENT_UNIT));
      x.files.set("/proc/2039339/cgroup", ENGINES_SCOPE);
    };

    const { code, report } = await run(w, ["--apply"]);

    expect(report.steps.find((s) => s.step === "restart-agent")?.ok).toBe(true);
    expect(w.events).toContain(`restart ${AGENT_UNIT}`);
    expect(code).toBe(0);
  });

  test("KillMode=process ignores a seat in the unit cgroup when cgroup.procs is unreadable", async () => {
    const w = makeWorld();
    w.files.delete(procsPath(CONTROLLER_UNIT));
    w.files.delete(procsPath(AGENT_UNIT));
    w.onControllerStart = (x): void => {
      defaultControllerStart(x);
      x.files.delete(procsPath(CONTROLLER_UNIT));
      x.files.delete(procsPath(AGENT_UNIT));
      x.files.set("/proc/2039339/cgroup", `0::${UNIT_CGROUP}/${AGENT_UNIT}\n`);
    };

    const { code, report } = await run(w, ["--apply"]);

    expect(report.refusals).toEqual([]);
    expect(report.steps.find((s) => s.step === "stop-controller")?.ok).toBe(true);
    expect(report.steps.find((s) => s.step === "restart-agent")?.ok).toBe(true);
    expect(w.events).toContain(`stop ${CONTROLLER_UNIT}`);
    expect(w.events).toContain(`restart ${AGENT_UNIT}`);
    expect(code).toBe(0);
  });

  test("a failed systemctl show at restart time refuses the agent restart", async () => {
    const w = makeWorld();
    const broken = { on: false };
    w.onControllerStart = (x): void => {
      defaultControllerStart(x);
      broken.on = true;
    };

    const { code, report } = await run(w, ["--apply"], {
      exec: flakyShow(w, AGENT_UNIT, broken),
    });

    expect(w.events).not.toContain(`restart ${AGENT_UNIT}`);
    const step = report.steps.find((s) => s.step === "restart-agent");
    expect(step?.ok).toBe(false);
    expect(step?.detail ?? "").toContain(`refusing to restart ${AGENT_UNIT}`);
    expect(step?.detail ?? "").toContain("loaded at preflight");
    expect(code).not.toBe(0);
  });

  test("a failed systemctl show after the lock wait refuses the controller stop", async () => {
    const w = withHeavyLock(makeWorld());
    const broken = { on: false };

    const { report } = await run(w, ["--apply"], {
      exec: flakyShow(w, CONTROLLER_UNIT, broken),
      acquireLock: () => {
        broken.on = true;
        return Promise.resolve({ release: () => undefined });
      },
    });

    expect(w.events).not.toContain(`stop ${CONTROLLER_UNIT}`);
    const step = report.steps.find((s) => s.step === "stop-controller");
    expect(step?.ok).toBe(false);
    expect(step?.detail ?? "").toContain(`refusing to stop ${CONTROLLER_UNIT}`);
    expect(step?.detail ?? "").toContain("loaded at preflight");
    expect(w.units.get(CONTROLLER_UNIT)?.active).toBe(true);
  });
});
