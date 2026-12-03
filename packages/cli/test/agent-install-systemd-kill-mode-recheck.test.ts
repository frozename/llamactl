import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from "node:child_process";

import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { FsLike, InstallLaunchdDeps } from "../src/commands/agent-install/index.js";

import { runAgentInstallSystemd } from "../src/commands/agent-install/systemd.js";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

const accessFromDisk: FsLike["accessSync"] = (path, mode) => {
  if (typeof path !== "string" && !(path instanceof URL)) {
    throw new Error("access shim requires string or URL path");
  }
  const p = typeof path === "string" ? path : path.pathname;
  if (!existsSync(p)) throw new Error("ENOENT");
  void mode;
};

interface SpawnCall {
  command: string;
  args: string[];
}

type FixtureEvent = { type: "systemctl"; args: string[] } | { type: "copy" };

function defaultFs(): FsLike {
  return {
    existsSync,
    mkdirSync,
    writeFileSync: (..._args: Parameters<typeof writeFileSync>): void => {
      /* noop in tests that touch the default fs — override when needed */
    },
    readFileSync,
    chmodSync: (..._args: Parameters<typeof chmodSync>): void => {
      /* noop */
    },
    copyFileSync: (..._args: Parameters<FsLike["copyFileSync"]>): void => {
      /* noop */
    },
    unlinkSync: (..._args: Parameters<FsLike["unlinkSync"]>): void => {
      /* noop */
    },
    statSync,
    accessSync: (..._args: Parameters<FsLike["accessSync"]>): void => {
      /* noop — existence + exec treated as satisfied */
    },
  } as unknown as FsLike;

  function statSync(..._args: Parameters<FsLike["statSync"]>): ReturnType<FsLike["statSync"]> {
    return {
      isFile: () => true,
      isDirectory: () => false,
    } as unknown as ReturnType<FsLike["statSync"]>;
  }
}

function makeTestDeps(over: Partial<InstallLaunchdDeps> = {}): {
  deps: InstallLaunchdDeps;
  stdoutChunks: string[];
  stderrChunks: string[];
} {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const defaults: InstallLaunchdDeps = {
    spawnSync: (_c, _a, _o): SpawnSyncReturns<string> => ({
      pid: 0,
      output: ["", "", ""],
      stdout: "",
      stderr: "",
      status: 0,
      signal: null,
    }),
    fs: defaultFs(),
    fetchAgentRelease: () =>
      Promise.resolve({
        ok: true,
        version: "v1.2.3",
        target: "linux-x64",
        path: "/tmp/fake-release-binary",
        sha256: "deadbeef",
        bytes: 0,
        signature: { verified: null, reason: "skipped" },
      }),
    buildAgentBinary: () =>
      Promise.resolve({ ok: true, outPath: "/tmp/fake-built-binary", code: 0 }),
    stdout: (c) => {
      stdoutChunks.push(c);
    },
    stderr: (c) => {
      stderrChunks.push(c);
    },
    now: Date.now,
    sleep: async () => {
      /* no-op for speed */
    },
    getuid: () => 501,
    platform: "linux",
    env: { HOME: "/home/tester", USER: "tester" },
    ...over,
  };
  return {
    deps: { ...defaults, ...over, env: { ...defaults.env, ...(over.env ?? {}) } },
    stdoutChunks,
    stderrChunks,
  };
}

function spawnResult(stdout: string, status = 0): SpawnSyncReturns<string> {
  return { pid: 0, output: [stdout, "", ""], stdout, stderr: "", status, signal: null };
}

const UNIT_NAME = "llamactl-agent.service";
const CONTROL_GROUP = `/user.slice/user-501.slice/user@501.service/app.slice/${UNIT_NAME}`;
const CGROUP_PROCS_PATH = `/sys/fs/cgroup${CONTROL_GROUP}/cgroup.procs`;
const LOADED_GUARD_SHOW =
  `LoadState=loaded\n` +
  `ActiveState=active\n` +
  `MainPID=1000\n` +
  `ControlGroup=${CONTROL_GROUP}\n`;
const POLL_SHOW = "ActiveState=active\nMainPID=1000\n";
const CONTROL_GROUP_SHOW_ARGS = [
  "--user",
  "show",
  "-p",
  "LoadState",
  "-p",
  "ActiveState",
  "-p",
  "MainPID",
  "-p",
  "ControlGroup",
  UNIT_NAME,
];

interface ControlGroupResponse {
  stdout: string;
  status: number;
}

type ControlGroupSequence = [ControlGroupResponse, ...ControlGroupResponse[]];

type CgroupAfterCopy = { type: "value"; value: string } | { type: "enoent" };

interface InstallFixtureOptions {
  controlGroupResponses: ControlGroupSequence;
  procsBeforeCopy: string;
  procsAfterCopy: CgroupAfterCopy;
}

interface InstallFixture {
  tmp: string;
  binary: string;
  installPath: string;
  unitPath: string;
  dirArg: string;
  deps: InstallLaunchdDeps;
  spawnCalls: SpawnCall[];
  events: FixtureEvent[];
  stdoutChunks: string[];
  stderrChunks: string[];
  counts: {
    unitWrites: number;
    binaryCopies: number;
    cgroupProcsReads: number;
  };
}

type ReadFilePath = Parameters<FsLike["readFileSync"]>[0];

function sameArgs(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((arg, index) => arg === right[index]);
}

function isControlGroupShow(command: string, args: string[]): boolean {
  return command === "systemctl" && sameArgs(args, CONTROL_GROUP_SHOW_ARGS);
}

function isActivePollShow(command: string, args: string[]): boolean {
  return (
    command === "systemctl" &&
    args.includes("show") &&
    args.includes("ActiveState") &&
    args.includes("MainPID") &&
    !args.includes("ControlGroup")
  );
}

function enoent(path: string): NodeJS.ErrnoException {
  const error = new Error(
    `ENOENT: no such file or directory, open '${path}'`,
  ) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  return error;
}

function makeInstallFixture(opts: InstallFixtureOptions): InstallFixture {
  const tmp = mkdtempSync(join(tmpdir(), "install-systemd-killmode-recheck-"));
  const binary = join(tmp, "agent-bin");
  writeFileSync(binary, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  chmodSync(binary, 0o755);
  const installPath = join(tmp, "bin", "llamactl-agent");
  const unitPath = join(tmp, ".config", "systemd", "user", UNIT_NAME);
  const dirArg = join(tmp, "agent");
  const counts = { unitWrites: 0, binaryCopies: 0, cgroupProcsReads: 0 };
  const spawnCalls: SpawnCall[] = [];
  const events: FixtureEvent[] = [];
  let binaryCopied = false;
  let controlGroupShowCount = 0;

  const spawn = (
    command: string,
    args: string[],
    _opts?: SpawnSyncOptionsWithStringEncoding,
  ): SpawnSyncReturns<string> => {
    spawnCalls.push({ command, args });
    if (command === "systemctl") events.push({ type: "systemctl", args });
    if (isControlGroupShow(command, args)) {
      const index = Math.min(controlGroupShowCount, opts.controlGroupResponses.length - 1);
      controlGroupShowCount++;
      const response = opts.controlGroupResponses[index]!;
      return spawnResult(response.stdout, response.status);
    }
    if (isActivePollShow(command, args)) return spawnResult(POLL_SHOW);
    if (command === "loginctl") return spawnResult("Linger=yes\n");
    return spawnResult("");
  };

  const realReadFileSync = readFileSync as unknown as (
    path: ReadFilePath,
    options?: unknown,
  ) => unknown;
  const statefulReadFileSync = ((path: ReadFilePath, options?: unknown): unknown => {
    if (String(path) === CGROUP_PROCS_PATH) {
      counts.cgroupProcsReads++;
      if (!binaryCopied) return opts.procsBeforeCopy;
      if (opts.procsAfterCopy.type === "enoent") throw enoent(CGROUP_PROCS_PATH);
      return opts.procsAfterCopy.value;
    }
    return realReadFileSync(path, options);
  }) as FsLike["readFileSync"];

  const fs = {
    ...defaultFs(),
    existsSync,
    mkdirSync,
    chmodSync,
    accessSync: accessFromDisk,
    writeFileSync: (
      file: Parameters<FsLike["writeFileSync"]>[0],
      data: Parameters<FsLike["writeFileSync"]>[1],
      options?: Parameters<FsLike["writeFileSync"]>[2],
    ): void => {
      if (String(file) === unitPath) counts.unitWrites++;
      writeFileSync(file, data, options);
    },
    copyFileSync: (
      src: Parameters<FsLike["copyFileSync"]>[0],
      dest: Parameters<FsLike["copyFileSync"]>[1],
    ): void => {
      const destPath = String(dest);
      mkdirSync(dirname(destPath), { recursive: true });
      copyFileSync(src, dest);
      if (destPath === installPath) {
        counts.binaryCopies++;
        binaryCopied = true;
        events.push({ type: "copy" });
      }
    },
    readFileSync: statefulReadFileSync,
  };

  const { deps, stdoutChunks, stderrChunks } = makeTestDeps({
    spawnSync: spawn,
    fs,
    getuid: () => 501,
    platform: "linux",
    env: { HOME: tmp, USER: "tester" },
  });

  return {
    tmp,
    binary,
    installPath,
    unitPath,
    dirArg,
    deps,
    spawnCalls,
    events,
    stdoutChunks,
    stderrChunks,
    counts,
  };
}

async function withInstallFixture<T>(
  opts: InstallFixtureOptions,
  run: (fixture: InstallFixture) => Promise<T> | T,
): Promise<T> {
  const fixture = makeInstallFixture(opts);
  try {
    return await run(fixture);
  } finally {
    rmSync(fixture.tmp, { recursive: true, force: true });
  }
}

function installArgs(fixture: InstallFixture): string[] {
  return [
    `--binary=${fixture.binary}`,
    `--install-path=${fixture.installPath}`,
    `--dir=${fixture.dirArg}`,
  ];
}

function mixedInstallArgs(fixture: InstallFixture): string[] {
  return ["--kill-mode=mixed", ...installArgs(fixture)];
}

function mutatingSystemctlCalls(fixture: InstallFixture): SpawnCall[] {
  return fixture.spawnCalls.filter(
    (call) =>
      call.command === "systemctl" &&
      (call.args.includes("daemon-reload") ||
        call.args.includes("enable") ||
        call.args.includes("restart")),
  );
}

function expectNoInstallMutation(fixture: InstallFixture): void {
  expect(fixture.counts.unitWrites).toBe(0);
  expect(mutatingSystemctlCalls(fixture)).toEqual([]);
}

const loadedControlGroup: ControlGroupResponse = { stdout: LOADED_GUARD_SHOW, status: 0 };

describe("install-systemd KillMode post-copy recheck", () => {
  test("refuses when an engine joins the unit cgroup while the binary is copied", async () => {
    await withInstallFixture(
      {
        controlGroupResponses: [loadedControlGroup],
        procsBeforeCopy: "1000\n",
        procsAfterCopy: { type: "value", value: "1000\n4242\n" },
      },
      async (fixture) => {
        const code = await runAgentInstallSystemd(mixedInstallArgs(fixture), fixture.deps);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("--kill-mode=mixed");
        expect(stderr).toContain("4242");
        expect(stderr).toContain(UNIT_NAME);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("refuses when the post-copy cgroup.procs read fails", async () => {
    await withInstallFixture(
      {
        controlGroupResponses: [loadedControlGroup],
        procsBeforeCopy: "1000\n",
        procsAfterCopy: { type: "enoent" },
      },
      async (fixture) => {
        const code = await runAgentInstallSystemd(mixedInstallArgs(fixture), fixture.deps);

        expect(code).toBe(1);
        expect(fixture.stderrChunks.join("")).toContain("cgroup");
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("refuses when the unit cannot be re-read after the binary copy", async () => {
    await withInstallFixture(
      {
        controlGroupResponses: [loadedControlGroup, { stdout: "", status: 1 }],
        procsBeforeCopy: "1000\n",
        procsAfterCopy: { type: "value", value: "1000\n" },
      },
      async (fixture) => {
        const code = await runAgentInstallSystemd(mixedInstallArgs(fixture), fixture.deps);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain(UNIT_NAME);
        expect(stderr).toContain("re-read");
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("re-checks after the binary copy and before daemon-reload, enable, and restart", async () => {
    await withInstallFixture(
      {
        controlGroupResponses: [loadedControlGroup],
        procsBeforeCopy: "1000\n",
        procsAfterCopy: { type: "value", value: "1000\n" },
      },
      async (fixture) => {
        const code = await runAgentInstallSystemd(mixedInstallArgs(fixture), fixture.deps);

        expect(code).toBe(0);
        const controlGroupEventIndexes = fixture.events.flatMap((event, index) =>
          event.type === "systemctl" && sameArgs(event.args, CONTROL_GROUP_SHOW_ARGS)
            ? [index]
            : [],
        );
        expect(controlGroupEventIndexes).toHaveLength(2);
        const copyIndex = fixture.events.findIndex((event) => event.type === "copy");
        expect(copyIndex).toBeGreaterThanOrEqual(0);
        expect(controlGroupEventIndexes[0]!).toBeLessThan(copyIndex);
        expect(controlGroupEventIndexes[1]!).toBeGreaterThan(copyIndex);

        const systemctlArgsAfterRecheck = fixture.events
          .slice(controlGroupEventIndexes[1]! + 1)
          .flatMap((event) => (event.type === "systemctl" ? [event.args] : []));
        expect(systemctlArgsAfterRecheck.slice(0, 3)).toEqual([
          ["--user", "daemon-reload"],
          ["--user", "enable", UNIT_NAME],
          ["--user", "restart", UNIT_NAME],
        ]);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("guard: an install without --kill-mode never reads the unit cgroup", async () => {
    await withInstallFixture(
      {
        controlGroupResponses: [loadedControlGroup],
        procsBeforeCopy: "1000\n",
        procsAfterCopy: { type: "value", value: "1000\n4242\n" },
      },
      async (fixture) => {
        const code = await runAgentInstallSystemd(installArgs(fixture), fixture.deps);

        expect(code).toBe(0);
        expect(
          fixture.spawnCalls.filter((call) => isControlGroupShow(call.command, call.args)),
        ).toEqual([]);
        expect(fixture.counts.cgroupProcsReads).toBe(0);
      },
    );
  });

  test("guard: a missing existing unit skips both cgroup reads", async () => {
    await withInstallFixture(
      {
        controlGroupResponses: [{ stdout: "LoadState=not-found\n", status: 0 }],
        procsBeforeCopy: "1000\n4242\n",
        procsAfterCopy: { type: "value", value: "1000\n4242\n" },
      },
      async (fixture) => {
        const code = await runAgentInstallSystemd(mixedInstallArgs(fixture), fixture.deps);

        expect(code).toBe(0);
        expect(fixture.counts.cgroupProcsReads).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("guard: --dry-run makes no systemctl or loginctl calls", async () => {
    await withInstallFixture(
      {
        controlGroupResponses: [loadedControlGroup],
        procsBeforeCopy: "1000\n",
        procsAfterCopy: { type: "value", value: "1000\n4242\n" },
      },
      async (fixture) => {
        const code = await runAgentInstallSystemd(
          ["--dry-run", ...mixedInstallArgs(fixture)],
          fixture.deps,
        );

        expect(code).toBe(0);
        expect(fixture.spawnCalls).toEqual([]);
      },
    );
  });
});
