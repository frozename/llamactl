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

interface SpawnStubConfig {
  responses?: {
    match: (command: string, args: string[]) => boolean;
    response: SpawnSyncReturns<string>;
    sticky?: boolean;
  }[];
  fallback?: SpawnSyncReturns<string>;
  onCall?: (call: SpawnCall) => void;
}

function makeSpawnStub(config: SpawnStubConfig): {
  spawn: InstallLaunchdDeps["spawnSync"];
  calls: SpawnCall[];
} {
  const calls: SpawnCall[] = [];
  const queued = (config.responses ?? []).slice();
  const fallback: SpawnSyncReturns<string> = config.fallback ?? {
    pid: 0,
    output: ["", "", ""],
    stdout: "",
    stderr: "",
    status: 0,
    signal: null,
  };
  const spawn: InstallLaunchdDeps["spawnSync"] = (
    command: string,
    args: string[],
    _opts?: SpawnSyncOptionsWithStringEncoding,
  ): SpawnSyncReturns<string> => {
    const call = { command, args: args.slice() };
    calls.push(call);
    config.onCall?.(call);
    for (let i = 0; i < queued.length; i++) {
      const entry = queued[i]!;
      if (entry.match(command, args)) {
        if (entry.sticky !== true) queued.splice(i, 1);
        return entry.response;
      }
    }
    return fallback;
  };
  return { spawn, calls };
}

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

function spawnResult(status: number, stdout = "", stderr = ""): SpawnSyncReturns<string> {
  return { pid: 0, output: [stdout, stderr, ""], stdout, stderr, status, signal: null };
}

function okExit(stdout = ""): SpawnSyncReturns<string> {
  return spawnResult(0, stdout);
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
const DEFAULT_MANAGER_ENVIRONMENT = "HOME=/home/tester\nLANG=C.UTF-8\nPATH=/usr/bin\n";
const MANAGER_ENVIRONMENT_OFF = `${DEFAULT_MANAGER_ENVIRONMENT}LLAMACTL_ENGINE_SCOPE=off\n`;

interface DropInFixture {
  name: string;
  content: string | ((tmp: string) => string) | null;
}

interface InstallFixtureOptions {
  cgroupProcs: string | null;
  dropIns?: DropInFixture[];
  managerEnvStdout?: string;
  managerEnvStderr?: string;
  managerEnvStatus?: number;
  env?: Record<string, string>;
}

interface CopyEvent {
  source: string;
  destination: string;
}

type InstallEvent =
  | { kind: "spawn"; command: string; args: string[] }
  | { kind: "copy"; source: string; destination: string };

interface InstallFixture {
  tmp: string;
  binary: string;
  installPath: string;
  unitPath: string;
  dirArg: string;
  deps: InstallLaunchdDeps;
  spawnCalls: SpawnCall[];
  copyEvents: CopyEvent[];
  events: InstallEvent[];
  stdoutChunks: string[];
  stderrChunks: string[];
  counts: {
    unitWrites: number;
    binaryCopies: number;
    cgroupProcsReads: number;
  };
}

type ReadFilePath = Parameters<FsLike["readFileSync"]>[0];

function cgroupReadFileSync(
  cgroupProcs: string | null,
  countRead: () => void,
): FsLike["readFileSync"] {
  const realReadFileSync = readFileSync as unknown as (
    path: ReadFilePath,
    options?: unknown,
  ) => unknown;
  return ((path: ReadFilePath, options?: unknown): unknown => {
    if (String(path) === CGROUP_PROCS_PATH) {
      countRead();
      if (cgroupProcs === null) {
        const error = new Error(
          `ENOENT: no such file or directory, open '${CGROUP_PROCS_PATH}'`,
        ) as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return cgroupProcs;
    }
    return realReadFileSync(path, options);
  }) as FsLike["readFileSync"];
}

function dropInDir(tmp: string): string {
  return join(tmp, ".config", "systemd", "user", `${UNIT_NAME}.d`);
}

function dropInPath(tmp: string, name: string): string {
  return join(dropInDir(tmp), name);
}

function writeFixtureDropIns(tmp: string, dropIns: DropInFixture[]): string[] {
  return dropIns.map((dropIn) => {
    mkdirSync(dropInDir(tmp), { recursive: true });
    const path = dropInPath(tmp, dropIn.name);
    if (dropIn.content === null) return path;
    const content = typeof dropIn.content === "function" ? dropIn.content(tmp) : dropIn.content;
    writeFileSync(path, content);
    return path;
  });
}

function dropInShow(stdoutOpts: { loadState: string; paths: string[] }): string {
  return `LoadState=${stdoutOpts.loadState}\nDropInPaths=${stdoutOpts.paths.join(" ")}\n`;
}

function makeInstallFixture(opts: InstallFixtureOptions): InstallFixture {
  const tmp = mkdtempSync(join(tmpdir(), "install-systemd-killmode-require-"));
  const binary = join(tmp, "agent-bin");
  writeFileSync(binary, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  chmodSync(binary, 0o755);
  const installPath = join(tmp, "bin", "llamactl-agent");
  const unitPath = join(tmp, ".config", "systemd", "user", UNIT_NAME);
  const dirArg = join(tmp, "agent");
  const counts = { unitWrites: 0, binaryCopies: 0, cgroupProcsReads: 0 };
  const copyEvents: CopyEvent[] = [];
  const events: InstallEvent[] = [];
  const dropInPaths = writeFixtureDropIns(tmp, opts.dropIns ?? []);

  const spawnStub = makeSpawnStub({
    responses: [
      {
        match: (command, args): boolean =>
          command === "systemctl" &&
          args.length === 2 &&
          args[0] === "--user" &&
          args[1] === "show-environment",
        response: spawnResult(
          opts.managerEnvStatus ?? 0,
          opts.managerEnvStdout ?? DEFAULT_MANAGER_ENVIRONMENT,
          opts.managerEnvStderr ?? "",
        ),
        sticky: true,
      },
      {
        match: (command, args): boolean => command === "systemctl" && args.includes("DropInPaths"),
        response: okExit(dropInShow({ loadState: "loaded", paths: dropInPaths })),
        sticky: true,
      },
      {
        match: (command, args): boolean => command === "systemctl" && args.includes("ControlGroup"),
        response: okExit(LOADED_GUARD_SHOW),
        sticky: true,
      },
      {
        match: (command, args): boolean =>
          command === "systemctl" &&
          args.includes("show") &&
          args.includes("ActiveState") &&
          args.includes("MainPID") &&
          !args.includes("ControlGroup"),
        response: okExit(POLL_SHOW),
      },
      {
        match: (command): boolean => command === "loginctl",
        response: okExit("Linger=yes\n"),
      },
    ],
    fallback: okExit(),
    onCall: (call): void => {
      events.push({ kind: "spawn", command: call.command, args: call.args.slice() });
    },
  });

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
      const event = { source: String(src), destination: destPath };
      copyEvents.push(event);
      events.push({ kind: "copy", ...event });
      if (destPath === installPath) counts.binaryCopies++;
      mkdirSync(dirname(destPath), { recursive: true });
      copyFileSync(src, dest);
    },
    readFileSync: cgroupReadFileSync(opts.cgroupProcs, () => {
      counts.cgroupProcsReads++;
    }),
  };

  const { deps, stdoutChunks, stderrChunks } = makeTestDeps({
    spawnSync: spawnStub.spawn,
    fs,
    getuid: () => 501,
    platform: "linux",
    env: { HOME: tmp, USER: "tester", ...(opts.env ?? {}) },
  });

  return {
    tmp,
    binary,
    installPath,
    unitPath,
    dirArg,
    deps,
    spawnCalls: spawnStub.calls,
    copyEvents,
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

function runMixedInstall(fixture: InstallFixture, extraArgs: string[] = []): Promise<number> {
  return runAgentInstallSystemd(
    ["--kill-mode=mixed", ...extraArgs, ...installArgs(fixture)],
    fixture.deps,
  );
}

const WARNING = "agent install-systemd: warning: --kill-mode=mixed";
const REMEDY = "--env=LLAMACTL_ENGINE_SCOPE=require";

describe("install-systemd KillMode mixed engine-scope requirement warning (#806)", () => {
  test("W1 warns when a live mixed install leaves LLAMACTL_ENGINE_SCOPE unset", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const code = await runMixedInstall(fixture);

      expect(code).toBe(0);
      expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      const stderr = fixture.stderrChunks.join("");
      expect(stderr).toContain(WARNING);
      expect(stderr).toContain(REMEDY);
      expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE unset");
      expect(stderr).not.toContain("LLAMACTL_ENGINE_SCOPE=off");
    });
  });

  test("W2 warns when the systemd user manager environment resolves scopes to on", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        managerEnvStdout: `${DEFAULT_MANAGER_ENVIRONMENT}LLAMACTL_ENGINE_SCOPE=on\n`,
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain(WARNING);
        expect(stderr).toContain('"on"');
        expect(stderr).toContain("systemd user manager environment");
      },
    );
  });

  test("W3 warns with the env-file path when the file resolves scopes to required", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const envFile = join(fixture.tmp, "agent.env");
      writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=required\n");
      const code = await runMixedInstall(fixture, [`--env-file=${envFile}`]);

      expect(code).toBe(0);
      const stderr = fixture.stderrChunks.join("");
      expect(stderr).toContain(WARNING);
      expect(stderr).toContain('"required"');
      expect(stderr).toContain(envFile);
    });
  });

  test("W4 warns with the drop-in path when a drop-in resolves scopes to on", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\n",
          },
        ],
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain(WARNING);
        expect(stderr).toContain(dropInPath(fixture.tmp, "10-scope.conf"));
      },
    );
  });

  test("W6 warns when --env sets a case variant Require, which engineScopeOptIn treats as on", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const code = await runMixedInstall(fixture, ["--env=LLAMACTL_ENGINE_SCOPE=Require"]);

      expect(code).toBe(0);
      const stderr = fixture.stderrChunks.join("");
      expect(stderr).toContain(WARNING);
      expect(stderr).toContain('LLAMACTL_ENGINE_SCOPE set to "Require" (--env)');
      expect(stderr).toContain(REMEDY);
    });
  });

  test("W7 warns when --env sets a padded ' require', which engineScopeOptIn treats as on", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const code = await runMixedInstall(fixture, ["--env=LLAMACTL_ENGINE_SCOPE= require"]);

      expect(code).toBe(0);
      const stderr = fixture.stderrChunks.join("");
      expect(stderr).toContain(WARNING);
      expect(stderr).toContain('LLAMACTL_ENGINE_SCOPE set to " require" (--env)');
      expect(stderr).toContain(REMEDY);
    });
  });

  test("W8 names both paths when a drop-in EnvironmentFile resolves scopes to on", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "20-scope-file.conf",
            content: (tmp: string): string => {
              const envFile = join(tmp, "scope.env");
              writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=on\n");
              return `[Service]\nEnvironmentFile=${envFile}\n`;
            },
          },
        ],
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain(WARNING);
        expect(stderr).toContain(
          `LLAMACTL_ENGINE_SCOPE set to "on" (EnvironmentFile ${join(fixture.tmp, "scope.env")} ` +
            `from drop-in ${dropInPath(fixture.tmp, "20-scope-file.conf")})`,
        );
      },
    );
  });

  test("W5 warns during dry-run without spawning when no scope is set", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const code = await runAgentInstallSystemd(
        ["--dry-run", "--kill-mode=mixed", ...installArgs(fixture)],
        fixture.deps,
      );

      expect(code).toBe(0);
      const stderr = fixture.stderrChunks.join("");
      expect(stderr).toContain(WARNING);
      expect(stderr).toContain(REMEDY);
      expect(fixture.spawnCalls).toEqual([]);
    });
  });

  test("G1 does not warn when --env requires engine scopes", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const code = await runMixedInstall(fixture, ["--env=LLAMACTL_ENGINE_SCOPE=require"]);

      expect(code).toBe(0);
      expect(fixture.stderrChunks.join("")).not.toContain(WARNING);
    });
  });

  test("G2 does not warn when the manager environment requires engine scopes", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        managerEnvStdout: `${DEFAULT_MANAGER_ENVIRONMENT}LLAMACTL_ENGINE_SCOPE=require\n`,
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(fixture.stderrChunks.join("")).not.toContain(WARNING);
      },
    );
  });

  test("G3 does not warn when a drop-in requires scopes over a manager value of on", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        managerEnvStdout: `${DEFAULT_MANAGER_ENVIRONMENT}LLAMACTL_ENGINE_SCOPE=on\n`,
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=require\n",
          },
        ],
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(fixture.stderrChunks.join("")).not.toContain(WARNING);
      },
    );
  });

  test("G4 does not warn when an env-file requires scopes over a manager value of on", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        managerEnvStdout: `${DEFAULT_MANAGER_ENVIRONMENT}LLAMACTL_ENGINE_SCOPE=on\n`,
      },
      async (fixture) => {
        const envFile = join(fixture.tmp, "agent.env");
        writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=require\n");
        const code = await runMixedInstall(fixture, [`--env-file=${envFile}`]);

        expect(code).toBe(0);
        expect(fixture.stderrChunks.join("")).not.toContain(WARNING);
      },
    );
  });

  test("G5 does not warn when an empty drop-in Environment falls back to manager require", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        managerEnvStdout: `${DEFAULT_MANAGER_ENVIRONMENT}LLAMACTL_ENGINE_SCOPE=require\n`,
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\nEnvironment=\n",
          },
        ],
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(fixture.stderrChunks.join("")).not.toContain(WARNING);
      },
    );
  });

  test("G6 does not warn for the default process kill mode", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const code = await runAgentInstallSystemd(installArgs(fixture), fixture.deps);

      expect(code).toBe(0);
      expect(fixture.stderrChunks.join("")).not.toContain(WARNING);
    });
  });

  test("G7 does not warn when the cgroup guard refuses the mixed install", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n4242\n" }, async (fixture) => {
      const code = await runMixedInstall(fixture);

      expect(code).toBe(1);
      const stderr = fixture.stderrChunks.join("");
      expect(stderr).toContain("refusing --kill-mode=mixed");
      expect(stderr).toContain("pid 4242");
      expect(stderr).not.toContain(WARNING);
    });
  });

  test("G8 does not warn when manager scope off refuses the mixed install", async () => {
    await withInstallFixture(
      { cgroupProcs: "1000\n", managerEnvStdout: MANAGER_ENVIRONMENT_OFF },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain(
          "--kill-mode=mixed is incompatible with LLAMACTL_ENGINE_SCOPE=off",
        );
        expect(stderr).not.toContain(WARNING);
      },
    );
  });
});
