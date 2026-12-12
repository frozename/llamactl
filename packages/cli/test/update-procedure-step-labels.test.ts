import { describe, expect, test } from "bun:test";

import type { ServiceInfo } from "../src/commands/update/services.js";

import {
  controllerLogSource,
  type DeployStep,
  stepLabel,
} from "../src/commands/update/procedure.js";
import { sha } from "./update-fakes.js";

// A full 40-hex sha: every label must shorten it, never echo it back.
const FULL_SHA = sha(10);

function info(over: Partial<ServiceInfo> = {}): ServiceInfo {
  return {
    role: "controller",
    name: "llamactl-controller.service",
    explicit: false,
    loaded: true,
    active: true,
    pid: 1,
    argv: ["/opt/bun", "/srv/llamactl/packages/cli/src/bin.ts", "controller", "serve"],
    cgroup: "/app.slice/llamactl-controller.service",
    cgroupProcs: null,
    killMode: "process",
    env: {},
    stdoutPath: null,
    journal: true,
    plistPath: null,
    ...over,
  };
}

const controller = info({ role: "controller", name: "llamactl-controller.service" });
const agent = info({ role: "agent", name: "llamactl-agent.service" });
const units = { agent, controller };
// `--agent-only`: the controller is central, so it is null in the context.
const agentOnly = { agent, controller: null };

describe("stepLabel", () => {
  test("lock and unlock name the heavy-job lock", () => {
    expect(stepLabel({ kind: "lock" }, units)).toBe(
      "taking the heavy-job lock before stopping anything",
    );
    expect(stepLabel({ kind: "unlock" }, units)).toBe("releasing the heavy-job lock");
  });

  test("stop-controller names the unit, and drops it when there is no local unit", () => {
    const step: DeployStep = { kind: "stop-controller" };
    expect(stepLabel(step, units)).toBe(
      "stopping llamactl-controller.service (managed model hosts keep serving)",
    );
    expect(stepLabel(step, agentOnly)).toBe("stopping the controller");
  });

  test("start-controller names the unit, and drops it when there is no local unit", () => {
    const step: DeployStep = { kind: "start-controller" };
    expect(stepLabel(step, units)).toBe("starting llamactl-controller.service");
    expect(stepLabel(step, agentOnly)).toBe("starting the controller");
  });

  test("switch shortens the sha and spells out every branch mode", () => {
    const main: DeployStep = { kind: "switch", sha: FULL_SHA, mode: { kind: "main" } };
    expect(stepLabel(main, units)).toBe(
      "switching the checkout to aaaaaaa on branch main (tracking origin/main)",
    );

    const branch: DeployStep = {
      kind: "switch",
      sha: FULL_SHA,
      mode: { kind: "branch", name: "feature/x" },
    };
    expect(stepLabel(branch, units)).toBe("switching the checkout to aaaaaaa on branch feature/x");

    const detach: DeployStep = { kind: "switch", sha: FULL_SHA, mode: { kind: "detach" } };
    expect(stepLabel(detach, units)).toBe("switching the checkout to aaaaaaa on a detached HEAD");

    for (const step of [main, branch, detach]) {
      expect(stepLabel(step, units).includes(FULL_SHA)).toBe(false);
    }
  });

  test("install names the exact bun install argv", () => {
    expect(stepLabel({ kind: "install" }, units)).toBe(
      "bun install --frozen-lockfile --ignore-scripts (dependencies changed)",
    );
  });

  test("await-controller, wait-idle and restart-agent name what they wait for", () => {
    expect(stepLabel({ kind: "await-controller" }, units)).toBe(
      "waiting for the controller to re-adopt the managed hosts",
    );
    expect(stepLabel({ kind: "wait-idle", seconds: 120 }, units)).toBe(
      "waiting up to 120 s for idle model hosts before restarting the agent",
    );
    expect(stepLabel({ kind: "restart-agent" }, units)).toBe("restarting llamactl-agent.service");
  });

  test("verify stays terse", () => {
    expect(stepLabel({ kind: "verify", sha: FULL_SHA }, units)).toBe("verifying");
  });
});

describe("controllerLogSource", () => {
  test("a stdout path the unit reported is read as a file", () => {
    expect(
      controllerLogSource(info({ stdoutPath: "/var/log/c.log", journal: false }), null),
    ).toEqual({
      kind: "file",
      path: "/var/log/c.log",
    });
  });

  test("a reported stdout path wins over the journal", () => {
    expect(
      controllerLogSource(info({ stdoutPath: "/var/log/c.log", journal: true }), null),
    ).toEqual({
      kind: "file",
      path: "/var/log/c.log",
    });
    expect(controllerLogSource(info({ stdoutPath: null, journal: true }), null)).toEqual({
      kind: "journal",
    });
  });

  test("no stdout path falls back to the journal, then to none", () => {
    expect(controllerLogSource(info({ stdoutPath: null, journal: true }), null)).toEqual({
      kind: "journal",
    });
    expect(controllerLogSource(info({ stdoutPath: null, journal: false }), null)).toEqual({
      kind: "none",
    });
  });

  test("an override reads a file instead of the journal", () => {
    expect(controllerLogSource(info({ stdoutPath: null, journal: true }), "/srv/ctl.log")).toEqual({
      kind: "file",
      path: "/srv/ctl.log",
    });
  });

  test("an override reads a file where there was no log source at all", () => {
    expect(controllerLogSource(info({ stdoutPath: null, journal: false }), "/srv/ctl.log")).toEqual(
      { kind: "file", path: "/srv/ctl.log" },
    );
  });

  test("an override wins over a stdout path the unit reported", () => {
    expect(
      controllerLogSource(info({ stdoutPath: "/var/log/c.log", journal: true }), "/srv/ctl.log"),
    ).toEqual({ kind: "file", path: "/srv/ctl.log" });
    expect(
      controllerLogSource(info({ stdoutPath: "/var/log/c.log", journal: false }), "/srv/ctl.log"),
    ).toEqual({ kind: "file", path: "/srv/ctl.log" });
  });
});
