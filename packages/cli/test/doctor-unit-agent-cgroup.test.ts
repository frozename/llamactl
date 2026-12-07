// Part of #806: doctor [units] warns when the live agent cgroup holds processes besides its main one
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildSystemdUnit } from "../src/commands/agent-install/systemd-template.js";
import * as doctorUnits from "../src/commands/doctor-units.js";
import { runDoctor } from "../src/commands/doctor.js";
import { killModeProblem, type ServiceInfo } from "../src/commands/update/services.js";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const UNIT = "llamactl-agent.service";
const CGROUP = "/user.slice/user-1000.slice/user@1000.service/app.slice/llamactl-agent.service";
const PROCS_PATH = "/sys/fs/cgroup/user.slice/a/llamactl-agent.service/cgroup.procs";
const LIVE_CGROUP = "/user.slice/a/llamactl-agent.service";
const SKIP_ARGS = ["--skip=agent", "--skip=docker", "--skip=kubernetes", "--skip=secrets"];

interface AgentUnitCgroupProbe {
  killMode: string | null;
  mainPid: number | null;
  cgroup: string;
  procs: number[];
}

type ReadAgentUnitCgroup = (
  unit: string,
  readFile: (path: string) => string | null,
) => AgentUnitCgroupProbe | null;

function captureStdout<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);

  process.stdout.write = (s: string | Uint8Array): boolean => {
    chunks.push(typeof s === "string" ? s : String(s));
    return true;
  };
  return fn()
    .then((result) => ({ result, out: chunks.join("") }))
    .finally(() => {
      process.stdout.write = original;
    });
}

function strayWarningLines(out: string): string[] {
  return out
    .split("\n")
    .filter((line) => line.includes("⚠") && line.includes("besides its main process"));
}

function expectNoStrayWarning(out: string): void {
  expect(out).not.toContain("besides its main process");
}

function writeAgentUnit(unitDir: string): void {
  writeFileSync(
    join(unitDir, UNIT),
    buildSystemdUnit({
      scope: "user",
      execPath: "/opt/llamactl/bin/llamactl",
      args: ["agent", "serve"],
      env: {},
      envFiles: [],
      killMode: "mixed",
    }),
  );
}

function countingProbe(result: AgentUnitCgroupProbe | null): {
  calls: number;
  probe: () => AgentUnitCgroupProbe | null;
} {
  let calls = 0;
  return {
    get calls(): number {
      return calls;
    },
    probe: (): AgentUnitCgroupProbe | null => {
      calls += 1;
      return result;
    },
  };
}

function expectReaderExported(): ReadAgentUnitCgroup {
  const exported = (doctorUnits as unknown as Record<string, unknown>)["readAgentUnitCgroup"];
  expect(typeof exported).toBe("function");
  return exported as ReadAgentUnitCgroup;
}

describe("runDoctor [units] live agent cgroup processes (#806)", () => {
  let unitDir: string;

  beforeEach(() => {
    unitDir = mkdtempSync(join(tmpdir(), "doctor-unit-agent-cgroup-"));
  });

  afterEach(() => {
    rmSync(unitDir, { force: true, recursive: true });
  });

  function runWithProbe(
    agentUnitCgroup: () => AgentUnitCgroupProbe | null,
    platform: NodeJS.Platform = "linux",
    dir = unitDir,
  ): Promise<{ result: number; out: string }> {
    const units = { platform, unitDir: dir, agentUnitCgroup };
    return captureStdout(() => runDoctor(SKIP_ARGS, { units }));
  }

  test("W1: a mixed live unit warns for two processes besides the main pid", async () => {
    writeAgentUnit(unitDir);
    const probe: AgentUnitCgroupProbe = {
      killMode: "mixed",
      mainPid: 100,
      cgroup: CGROUP,
      procs: [100, 200, 300],
    };

    const { result, out } = await runWithProbe(() => probe);

    expect(result).toBe(1);
    const warnings = out
      .split("\n")
      .filter(
        (line) =>
          line.includes("⚠") &&
          line.includes("llamactl-agent.service KillMode=mixed (systemctl --user show)"),
      );
    expect(warnings).toHaveLength(1);
    expect(warnings[0] ?? "").toContain("2 process(es) besides its main process (pid 200, 300)");
    expect(warnings[0] ?? "").toContain("stopping or restarting the agent kills them");

    const fixLine = out
      .split("\n")
      .find((line) => line.includes("↳ ") && line.includes("killmode.conf"));
    expect(fixLine).toBeDefined();
    expect(fixLine ?? "").toContain(
      "an unchanged re-apply adopts the running engine and does not move it",
    );
    expect(fixLine ?? "").toContain(join(unitDir, "llamactl-agent.service.d", "killmode.conf"));
    expect(fixLine ?? "").toContain("KillMode=process");
    expect(fixLine ?? "").toContain("re-run llamactl doctor to confirm");
    expect(fixLine ?? "").not.toContain("re-apply their workloads so");
  });

  test("W2: control-group with no main pid counts every process", async () => {
    writeAgentUnit(unitDir);
    const probe: AgentUnitCgroupProbe = {
      killMode: "control-group",
      mainPid: null,
      cgroup: CGROUP,
      procs: [200],
    };

    const { result, out } = await runWithProbe(() => probe);

    expect(result).toBe(1);
    const warnings = strayWarningLines(out);
    expect(warnings).toHaveLength(1);
    expect(warnings[0] ?? "").toContain("KillMode=control-group");
    expect(warnings[0] ?? "").toContain("1 process(es) besides its main process (pid 200)");
  });

  test("Q1: a live cgroup holding only its main process stays quiet", async () => {
    writeAgentUnit(unitDir);
    const counted = countingProbe({
      killMode: "mixed",
      mainPid: 100,
      cgroup: CGROUP,
      procs: [100],
    });

    const { result, out } = await runWithProbe(counted.probe);

    expect(counted.calls).toBe(1);
    expect(result).toBe(0);
    expectNoStrayWarning(out);
  });

  test("Q2: KillMode=process stays quiet even with stray processes", async () => {
    writeAgentUnit(unitDir);
    const counted = countingProbe({
      killMode: "process",
      mainPid: 100,
      cgroup: CGROUP,
      procs: [100, 200],
    });

    const { result, out } = await runWithProbe(counted.probe);

    expect(counted.calls).toBe(1);
    expect(result).toBe(0);
    expectNoStrayWarning(out);
  });

  test("Q3: KillMode=none stays quiet even with stray processes", async () => {
    writeAgentUnit(unitDir);
    const counted = countingProbe({
      killMode: "none",
      mainPid: 100,
      cgroup: CGROUP,
      procs: [100, 200],
    });

    const { result, out } = await runWithProbe(counted.probe);

    expect(counted.calls).toBe(1);
    expect(result).toBe(0);
    expectNoStrayWarning(out);
  });

  test("Q4: an unreadable live KillMode stays quiet", async () => {
    writeAgentUnit(unitDir);
    const counted = countingProbe({
      killMode: null,
      mainPid: 100,
      cgroup: CGROUP,
      procs: [100, 200],
    });

    const { result, out } = await runWithProbe(counted.probe);

    expect(counted.calls).toBe(1);
    expect(result).toBe(0);
    expectNoStrayWarning(out);
  });

  test("Q5: an unreadable live agent cgroup stays quiet", async () => {
    writeAgentUnit(unitDir);
    const counted = countingProbe(null);

    const { result, out } = await runWithProbe(counted.probe);

    expect(counted.calls).toBe(1);
    expect(result).toBe(0);
    expectNoStrayWarning(out);
  });

  test("Q6: darwin never asks for the linux cgroup probe", async () => {
    writeAgentUnit(unitDir);
    const dangerous: AgentUnitCgroupProbe = {
      killMode: "mixed",
      mainPid: 100,
      cgroup: CGROUP,
      procs: [100, 200],
    };
    const control = countingProbe(dangerous);

    const controlRun = await runWithProbe(control.probe, "linux");
    expect(control.calls).toBe(1);
    expect(strayWarningLines(controlRun.out)).toHaveLength(1);

    const darwinProbe = countingProbe(dangerous);
    const { result, out } = await runWithProbe(darwinProbe.probe, "darwin");

    expect(darwinProbe.calls).toBe(0);
    expect(result).toBe(0);
    expectNoStrayWarning(out);
  });

  test("Q7: a unit dir with no agent unit or drop-in never asks for the probe", async () => {
    const controlDir = mkdtempSync(join(tmpdir(), "doctor-unit-agent-cgroup-control-"));
    const dangerous: AgentUnitCgroupProbe = {
      killMode: "mixed",
      mainPid: 100,
      cgroup: CGROUP,
      procs: [100, 200],
    };
    try {
      writeAgentUnit(controlDir);
      const control = countingProbe(dangerous);
      const controlRun = await runWithProbe(control.probe, "linux", controlDir);
      expect(control.calls).toBe(1);
      expect(strayWarningLines(controlRun.out)).toHaveLength(1);
    } finally {
      rmSync(controlDir, { force: true, recursive: true });
    }

    const emptyDirProbe = countingProbe(dangerous);
    const { result, out } = await runWithProbe(emptyDirProbe.probe);

    expect(emptyDirProbe.calls).toBe(0);
    expect(result).toBe(0);
    expectNoStrayWarning(out);
  });

  test("K1: doctor warning parity with the update KillMode refusal", async () => {
    writeAgentUnit(unitDir);
    const rows: { killMode: string | null; mainPid: number | null; procs: number[] }[] = [
      { killMode: "mixed", mainPid: 100, procs: [100, 200] },
      { killMode: "control-group", mainPid: null, procs: [200] },
      { killMode: "bogus-mode", mainPid: 100, procs: [100, 200] },
      { killMode: "process", mainPid: 100, procs: [100, 200] },
      { killMode: "none", mainPid: 100, procs: [100, 200] },
      { killMode: null, mainPid: 100, procs: [100, 200] },
      { killMode: "mixed", mainPid: 100, procs: [100] },
    ];
    const warnedRows: boolean[] = [];

    for (const row of rows) {
      const { killMode, mainPid, procs } = row;
      const { out } = await runWithProbe(() => ({
        killMode,
        mainPid,
        cgroup: CGROUP,
        procs,
      }));
      const warned = strayWarningLines(out).length > 0;
      const refused =
        killModeProblem({
          role: "agent",
          name: UNIT,
          explicit: false,
          loaded: true,
          active: true,
          pid: mainPid,
          argv: [],
          cgroup: CGROUP,
          killMode,
          cgroupProcs: procs,
          env: {},
          stdoutPath: null,
          journal: false,
          plistPath: null,
        } satisfies ServiceInfo) !== null;
      warnedRows.push(warned);
      expect(warned).toBe(refused);
    }

    expect(warnedRows.slice(0, 3)).toEqual([true, true, true]);
  });
});

describe("doctor --help and default probe wiring for the live agent cgroup (#806)", () => {
  test("H1: help documents the live cgroup process warning", async () => {
    const { result, out } = await captureStdout(() => runDoctor(["--help"]));

    expect(result).toBe(0);
    const flat = out.replaceAll(/\s+/g, " ");
    expect(flat).toContain(
      "the agent unit also warns when its live KillMode (systemctl --user show) kills its cgroup and cgroup.procs lists any process besides its main one",
    );
  });

  test("D1: defaultUnitProbeOptions wires agentUnitCgroup", () => {
    const options = doctorUnits.defaultUnitProbeOptions("linux", { XDG_CONFIG_HOME: "/cfg" });
    const fields = options as unknown as Record<string, unknown>;

    expect(typeof fields["agentUnitCgroup"]).toBe("function");
  });
});

describe("readAgentUnitCgroup with a fake systemctl on PATH (#806)", () => {
  let binDir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    binDir = mkdtempSync(join(tmpdir(), "doctor-agent-cgroup-bin-"));
    savedPath = process.env["PATH"];
  });

  afterEach(() => {
    if (savedPath === undefined) {
      delete process.env["PATH"];
    } else {
      process.env["PATH"] = savedPath;
    }
    rmSync(binDir, { force: true, recursive: true });
  });

  function installSystemctl(lines: readonly string[], exitCode = 0): void {
    const argvCheck = [
      '[ "$#" -ne 11 ]',
      '[ "$1" != "--user" ]',
      '[ "$2" != "show" ]',
      '[ "$3" != "-p" ]',
      '[ "$4" != "LoadState" ]',
      '[ "$5" != "-p" ]',
      '[ "$6" != "KillMode" ]',
      '[ "$7" != "-p" ]',
      '[ "$8" != "MainPID" ]',
      '[ "$9" != "-p" ]',
      '[ "${10}" != "ControlGroup" ]',
      '[ "${11}" != "llamactl-agent.service" ]',
    ].join(" || ");
    const printed = lines.map((line) => `'${line}'`).join(" ");
    const path = join(binDir, "systemctl");
    writeFileSync(
      path,
      [
        "#!/bin/sh",
        `if ${argvCheck}; then`,
        "  exit 3",
        "fi",
        `printf '%s\\n' ${printed}`,
        `exit ${String(exitCode)}`,
        "",
      ].join("\n"),
    );
    chmodSync(path, 0o755);
    process.env["PATH"] = `${binDir}:${savedPath ?? ""}`;
  }

  function readWithFiles(files: Map<string, string>): AgentUnitCgroupProbe | null {
    const readAgentUnitCgroup = expectReaderExported();
    return readAgentUnitCgroup(UNIT, (path) => files.get(path) ?? null);
  }

  const loadedMixedShow = [
    "LoadState=loaded",
    "KillMode=mixed",
    "MainPID=100",
    `ControlGroup=${LIVE_CGROUP}`,
  ];

  test("P1: parses systemctl properties and cgroup.procs", () => {
    installSystemctl(loadedMixedShow);
    const files = new Map([[PROCS_PATH, "100\n200\n"]]);

    expect(readWithFiles(files)).toEqual({
      killMode: "mixed",
      mainPid: 100,
      cgroup: LIVE_CGROUP,
      procs: [100, 200],
    });
  });

  test("P2: MainPID=0 means there is no main pid", () => {
    installSystemctl([
      "LoadState=loaded",
      "KillMode=mixed",
      "MainPID=0",
      `ControlGroup=${LIVE_CGROUP}`,
    ]);
    const files = new Map([[PROCS_PATH, "200\n"]]);

    expect(readWithFiles(files)).toEqual({
      killMode: "mixed",
      mainPid: null,
      cgroup: LIVE_CGROUP,
      procs: [200],
    });
  });

  test("P3: a nonzero systemctl exit returns null even with property stdout", () => {
    installSystemctl(loadedMixedShow, 1);
    const files = new Map([[PROCS_PATH, "100\n200\n"]]);

    expect(readWithFiles(files)).toBeNull();
  });

  test("P4: a not-found unit or an empty ControlGroup returns null", () => {
    // The root cgroup.procs is readable too, so an empty ControlGroup that
    // slipped past the guard would read it and return a probe.
    const files = new Map([
      [PROCS_PATH, "100\n200\n"],
      ["/sys/fs/cgroup/cgroup.procs", "1\n2\n"],
    ]);
    const variants = [
      ["LoadState=not-found", "KillMode=mixed", "MainPID=100", `ControlGroup=${LIVE_CGROUP}`],
      ["LoadState=loaded", "KillMode=mixed", "MainPID=100", "ControlGroup="],
    ];

    for (const variant of variants) {
      installSystemctl(variant);
      expect(readWithFiles(files)).toBeNull();
    }
  });

  test("P5: an unreadable cgroup.procs returns null", () => {
    installSystemctl(loadedMixedShow);

    expect(readWithFiles(new Map())).toBeNull();
  });
});
