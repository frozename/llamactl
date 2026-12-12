// Part of #806: docs/self-update.md describes the controller hand-over KillMode guard
import { MANAGED_BY_LABEL } from "@llamactl/remote/workload/modelhost-schema";
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import type { ServiceInfo } from "../src/commands/update/services.js";

import {
  type CentralHostView,
  type HandoverDeps,
  handoverKillModeProblem,
  type HandoverOptions,
  runControllerHandover,
} from "../src/commands/controller-handover.js";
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

describe("docs/self-update.md controller hand-over KillMode guard", () => {
  test("D1: documents when the hand-over applies the controller rule", () => {
    const section = managersSection();
    expect(section).toContain(
      "`llamactl controller handover --to=<central> --node=<name>` applies the same controller rule before it stops the local controller",
    );
    expect(section).toContain(
      "before it queries the central or writes any label, `--dry-run` included",
    );
    expect(section).toContain("When a local controller holds the workloads lock");
  });

  test("D2: documents that no update fallback or engine-scope setting applies", () => {
    const section = managersSection();
    expect(section).toContain("unlike `llamactl update`, it has no pid-file fallback");
    expect(section).toContain("`LLAMACTL_ENGINE_SCOPE` does not change this");
  });

  test("D3: documents the hand-over refusal shapes and their no-mutation outcome", () => {
    const section = managersSection();
    expect(section).toContain("a loaded systemd unit for which systemd reports no KillMode");
    expect(section).toContain("a controller whose unit is not loaded");
    expect(section).toContain("with nothing labelled and the local controller still running");
  });

  test("D4: documents the stop-time re-check and the labels left after a refused stop", () => {
    const section = managersSection();
    expect(section).toContain("checks the unit again right before `systemctl --user stop`");
    expect(section).toContain("leaves the hosts labelled `llamactl.io/managed-by=<central>`");
  });

  test("D5: documents why launchd jobs do not get the KillMode check", () => {
    const section = managersSection();
    expect(section).toContain(
      "launchd jobs carry no KillMode, so on macOS the job is booted out and disabled without this check",
    );
  });

  test("D6: places the hand-over paragraph between the update remedy and doctor check", () => {
    const section = managersSection();
    const handover = section.indexOf("`llamactl controller handover --to=");
    const remedy = section.indexOf("To clear it, set `KillMode=process` on the controller unit.");
    const doctor = section.indexOf(
      "`llamactl doctor` reports the controller unit's effective KillMode",
    );
    expect(remedy).toBeGreaterThanOrEqual(0);
    expect(doctor).toBeGreaterThanOrEqual(0);
    expect(handover).toBeGreaterThan(remedy);
    expect(handover).toBeLessThan(doctor);
  });
});

describe("controller hand-over KillMode source tie-ins", () => {
  const MAIN_PID = 1000;
  const OTHER_PID = 4242;
  const UNIT = "llamactl-controller.service";
  const LABEL = "com.llamactl.controller";
  const CGROUP =
    "/user.slice/user-501.slice/user@501.service/app.slice/llamactl-controller.service";

  test("T1: handoverKillModeProblem distinguishes dangerous, unreadable and launchd units", () => {
    const mixedWithEngine: ServiceInfo = {
      role: "controller",
      name: UNIT,
      explicit: false,
      loaded: true,
      active: true,
      pid: MAIN_PID,
      argv: [],
      cgroup: CGROUP,
      killMode: "mixed",
      cgroupProcs: [MAIN_PID, OTHER_PID],
      env: {},
      stdoutPath: null,
      journal: false,
      plistPath: null,
    };
    const mixedUnreadable: ServiceInfo = {
      role: "controller",
      name: UNIT,
      explicit: false,
      loaded: true,
      active: true,
      pid: MAIN_PID,
      argv: [],
      cgroup: CGROUP,
      killMode: "mixed",
      cgroupProcs: null,
      env: {},
      stdoutPath: null,
      journal: false,
      plistPath: null,
    };
    const launchd: ServiceInfo = {
      role: "controller",
      name: LABEL,
      explicit: false,
      loaded: true,
      active: true,
      pid: MAIN_PID,
      argv: [],
      cgroup: null,
      killMode: null,
      cgroupProcs: null,
      env: {},
      stdoutPath: null,
      journal: false,
      plistPath: null,
    };

    const mixedProblem = handoverKillModeProblem(mixedWithEngine);
    expect(mixedProblem ?? "").toContain(`pid ${String(OTHER_PID)}`);
    expect((mixedProblem ?? "").endsWith("set KillMode=process on the unit first")).toBe(true);

    const unreadableProblem = handoverKillModeProblem(mixedUnreadable);
    expect(unreadableProblem ?? "").toContain("cannot be read");

    expect(handoverKillModeProblem(launchd)).toBeNull();
  });

  const noop = (): void => undefined;

  const BASE_OPTIONS: HandoverOptions = {
    to: "central",
    node: "m4pro",
    timeoutMs: 1000,
    pollMs: 100,
    dryRun: false,
    controllerUnit: null,
  };

  test("T2: a controller-unit refusal happens before central queries, labels or stops", async () => {
    let queryCentralCalls = 0;
    let labelHostCalls = 0;
    let stopLocalControllerCalls = 0;
    let clock = 0;
    const stderr: string[] = [];
    const deps: HandoverDeps = {
      listLocalHosts: () => [
        { name: "host", specHash: "hosthash", enabled: true, managedBy: null },
      ],
      listLocalModelRuns: () => [],
      readLocalEngine: () => null,
      queryCentral: () => {
        queryCentralCalls += 1;
        return Promise.reject(new Error("queryCentral must not run"));
      },
      labelHost: () => {
        labelHostCalls += 1;
      },
      unlabelHost: noop,
      checkLocalController: () => Promise.resolve("refusing to stop the local controller: x"),
      stopLocalController: () => {
        stopLocalControllerCalls += 1;
        return Promise.resolve({ ok: true, detail: "stopLocalController must not run" });
      },
      // An advancing clock: if the unit check ever ran after verifyAdoption, the
      // rejecting queryCentral would time out and return 1 instead of polling forever.
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      stdout: noop,
      stderr: (line) => {
        stderr.push(line);
      },
    };

    const result = await runControllerHandover({ ...BASE_OPTIONS, dryRun: true }, deps);

    expect(result).toBe(1);
    expect(queryCentralCalls).toBe(0);
    expect(labelHostCalls).toBe(0);
    expect(stopLocalControllerCalls).toBe(0);
    expect(stderr.join("\n")).toContain(
      "nothing was labelled and the local controller keeps running",
    );
  });

  test("T3: a stop-time refusal leaves the adopted labels in place", async () => {
    const labelCalls: [string, string][] = [];
    const labels = new Map<string, string>();
    let unlabelHostCalls = 0;
    const stderr: string[] = [];
    const host = { name: "host", specHash: "hosthash", enabled: true, managedBy: null };
    const opts: HandoverOptions = { ...BASE_OPTIONS, dryRun: false };
    const deps: HandoverDeps = {
      listLocalHosts: () => [host],
      listLocalModelRuns: () => [],
      readLocalEngine: () => null,
      queryCentral: () => {
        const view: CentralHostView = {
          found: true,
          node: opts.node,
          managedBy: null,
          specHash: host.specHash,
          controllerPid: 1,
          live: { state: "Running", pid: 1, specHash: null },
        };
        return Promise.resolve(view);
      },
      labelHost: (name, manager) => {
        labelCalls.push([name, manager]);
        labels.set(name, manager);
      },
      unlabelHost: (name) => {
        unlabelHostCalls += 1;
        labels.delete(name);
      },
      checkLocalController: () => Promise.resolve(null),
      stopLocalController: () => Promise.resolve({ ok: false, detail: "re-check refused" }),
      now: () => 0,
      sleep: () => Promise.resolve(),
      stdout: noop,
      stderr: (line) => {
        stderr.push(line);
      },
    };

    const result = await runControllerHandover(opts, deps);

    expect(result).toBe(1);
    expect(labelCalls).toEqual([["host", "central"]]);
    expect(unlabelHostCalls).toBe(0);
    expect(labels.get("host")).toBe("central");
    expect(stderr.join("\n")).toContain("llamactl.io/managed-by=central");
    expect(stderr.join("\n")).toContain("the local controller is still running");
  });

  test("T4: the managed-by label key stays stable", () => {
    expect(MANAGED_BY_LABEL).toBe("llamactl.io/managed-by");
  });
});
