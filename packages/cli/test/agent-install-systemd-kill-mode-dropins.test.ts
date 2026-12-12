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
    calls.push({ command, args });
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

function okExit(stdout = ""): SpawnSyncReturns<string> {
  return { pid: 0, output: [stdout, "", ""], stdout, stderr: "", status: 0, signal: null };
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

interface DropInFixture {
  name: string;
  /** null lists the path in DropInPaths without creating the file. */
  content: string | ((tmp: string) => string) | null;
}

interface InstallFixtureOptions {
  cgroupProcs: string | null;
  guardStdout?: string;
  dropIns?: DropInFixture[];
  dropInLoadState?: string;
  env?: Record<string, string>;
}

interface InstallFixture {
  tmp: string;
  binary: string;
  installPath: string;
  unitPath: string;
  dirArg: string;
  deps: InstallLaunchdDeps;
  spawnCalls: SpawnCall[];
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
  const paths = stdoutOpts.paths.join(" ");
  const dropInLine = paths === "" ? "" : `DropInPaths=${paths}\n`;
  return `LoadState=${stdoutOpts.loadState}\n${dropInLine}`;
}

function makeInstallFixture(opts: InstallFixtureOptions): InstallFixture {
  const tmp = mkdtempSync(join(tmpdir(), "install-systemd-killmode-dropins-"));
  const binary = join(tmp, "agent-bin");
  writeFileSync(binary, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  chmodSync(binary, 0o755);
  const installPath = join(tmp, "bin", "llamactl-agent");
  const unitPath = join(tmp, ".config", "systemd", "user", UNIT_NAME);
  const dirArg = join(tmp, "agent");
  const counts = { unitWrites: 0, binaryCopies: 0, cgroupProcsReads: 0 };
  const dropInPaths = writeFixtureDropIns(tmp, opts.dropIns ?? []);

  const spawnStub = makeSpawnStub({
    responses: [
      {
        match: (command, args): boolean => command === "systemctl" && args.includes("DropInPaths"),
        response: okExit(
          dropInShow({ loadState: opts.dropInLoadState ?? "loaded", paths: dropInPaths }),
        ),
        sticky: true,
      },
      {
        match: (command, args): boolean => command === "systemctl" && args.includes("ControlGroup"),
        response: okExit(opts.guardStdout ?? LOADED_GUARD_SHOW),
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

function mutatingSystemctlCalls(fixture: InstallFixture): SpawnCall[] {
  return fixture.spawnCalls.filter(
    (call) =>
      call.command === "systemctl" &&
      (call.args.includes("daemon-reload") || call.args.includes("restart")),
  );
}

function expectNoInstallMutation(fixture: InstallFixture): void {
  expect(mutatingSystemctlCalls(fixture)).toEqual([]);
  expect(fixture.counts.unitWrites).toBe(0);
  expect(fixture.counts.binaryCopies).toBe(0);
}

describe("install-systemd KillMode drop-in environment", () => {
  test("R1 refuses a Service drop-in that disables engine scopes", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("R2 refuses a quoted multi-assignment drop-in that disables engine scopes", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: '[Service]\nEnvironment="HF_HOME=/x" "LLAMACTL_ENGINE_SCOPE=off"\n',
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("R3 refuses a drop-in EnvironmentFile that disables engine scopes", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: (tmp): string => `[Service]\nEnvironmentFile=-${join(tmp, "scope.env")}\n`,
          },
        ],
      },
      async (fixture) => {
        const scopeEnv = join(fixture.tmp, "scope.env");
        writeFileSync(scopeEnv, "LLAMACTL_ENGINE_SCOPE=off\n");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(scopeEnv);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("R4 lets a later drop-in EnvironmentFile override an --env-file scope", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: (tmp): string => `[Service]\nEnvironmentFile=${join(tmp, "b.env")}\n`,
          },
        ],
      },
      async (fixture) => {
        const envA = join(fixture.tmp, "a.env");
        const envB = join(fixture.tmp, "b.env");
        writeFileSync(envA, "LLAMACTL_ENGINE_SCOPE=off\n");
        writeFileSync(envB, "LLAMACTL_ENGINE_SCOPE=on\n");
        const code = await runMixedInstall(fixture, [`--env-file=${envA}`]);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("R5 lets a drop-in reset the EnvironmentFile list", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [{ name: "10-reset.conf", content: "[Service]\nEnvironmentFile=\n" }],
      },
      async (fixture) => {
        const envA = join(fixture.tmp, "a.env");
        writeFileSync(envA, "LLAMACTL_ENGINE_SCOPE=off\n");
        const code = await runMixedInstall(fixture, [`--env-file=${envA}`]);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("G1 lets an EnvironmentFile scope override a drop-in Environment scope", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
          },
        ],
      },
      async (fixture) => {
        const envFile = join(fixture.tmp, "agent.env");
        writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=on\n");
        const code = await runMixedInstall(fixture, [`--env-file=${envFile}`]);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("G2 ignores a scope assignment outside the Service section", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Unit]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
          },
        ],
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("G3 skips drop-ins when the DropInPaths probe says the unit is not loaded", async () => {
    await withInstallFixture(
      { cgroupProcs: "1000\n", dropInLoadState: "not-found" },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("G4 dry-run makes zero spawn calls", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const code = await runAgentInstallSystemd(
        ["--dry-run", "--kill-mode=mixed", ...installArgs(fixture)],
        fixture.deps,
      );

      expect(code).toBe(0);
      expect(fixture.spawnCalls).toEqual([]);
    });
  });

  test("G5 a live install without --kill-mode never queries DropInPaths", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const code = await runAgentInstallSystemd(installArgs(fixture), fixture.deps);

      expect(code).toBe(0);
      const systemctlCalls = fixture.spawnCalls.filter((call) => call.command === "systemctl");
      expect(systemctlCalls.some((call) => call.args.includes("DropInPaths"))).toBe(false);
      expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=process");
    });
  });

  test("G6 an --env-file off refusal still names the --env-file source", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const envFile = join(fixture.tmp, "agent.env");
      writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=off\n");
      const code = await runMixedInstall(fixture, [`--env-file=${envFile}`]);

      expect(code).toBe(1);
      const stderr = fixture.stderrChunks.join("");
      expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
      expect(stderr).toContain("set by --env-file");
      expect(stderr).toContain(envFile);
      expectNoInstallMutation(fixture);
    });
  });

  test("G7 honours whitespace around '=' in drop-in assignments, as systemd does", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment = LLAMACTL_ENGINE_SCOPE=off\n",
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("G9 refuses when a drop-in listed by systemd cannot be read", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          { name: "10-ok.conf", content: "[Service]\nEnvironment=HF_HOME=/x\n" },
          { name: "20-missing.conf", content: null },
        ],
      },
      async (fixture) => {
        const missing = dropInPath(fixture.tmp, "20-missing.conf");
        expect(existsSync(missing)).toBe(false);
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain(`cannot read drop-in ${missing} listed by systemd`);
        expectNoInstallMutation(fixture);
        expect(existsSync(fixture.unitPath)).toBe(false);
      },
    );
  });

  test("G10 an empty drop-in Environment= clears an earlier drop-in scope", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
          },
          { name: "20-reset.conf", content: "[Service]\nEnvironment=\n" },
        ],
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(fixture.stderrChunks.join("")).not.toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("G8 honours whitespace around '=' in a drop-in EnvironmentFile reset", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [{ name: "10-reset.conf", content: "[Service]\nEnvironmentFile =\n" }],
      },
      async (fixture) => {
        const envA = join(fixture.tmp, "a.env");
        writeFileSync(envA, "LLAMACTL_ENGINE_SCOPE=off\n");
        const code = await runMixedInstall(fixture, [`--env-file=${envA}`]);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });
});

describe("install-systemd KillMode drop-in line continuations", () => {
  test("C1 refuses a Service Environment continuation that disables engine scopes", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=HF_HOME=/x \\\n  LLAMACTL_ENGINE_SCOPE=off\n",
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("C2 refuses when the continued Environment value starts on the next line", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=\\\nLLAMACTL_ENGINE_SCOPE=off\n",
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("C3 skips a comment line inside a continued Environment value", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=HF_HOME=/x \\\n# note\nLLAMACTL_ENGINE_SCOPE=off\n",
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("C4 refuses an EnvironmentFile path on a continuation line", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: (tmp): string => {
              const envPath = join(tmp, "scope.env");
              writeFileSync(envPath, "LLAMACTL_ENGINE_SCOPE=off\n");
              return `[Service]\nEnvironmentFile=\\\n${envPath}\n`;
            },
          },
        ],
      },
      async (fixture) => {
        const envPath = join(fixture.tmp, "scope.env");
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain(`(set by EnvironmentFile ${envPath} from drop-in ${path})`);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("C5 lets a continued later Environment value re-enable engine scopes", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content:
              "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\nEnvironment=HF_HOME=/x \\\n LLAMACTL_ENGINE_SCOPE=on\n",
          },
        ],
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("K1 does not treat an escaped trailing backslash as a continuation", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=HF_HOME=/x\\\\\nLLAMACTL_ENGINE_SCOPE=off\n",
          },
        ],
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("K2 ends a continuation at an empty line, so the next Environment line stands alone", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content:
              "[Service]\nEnvironment=HF_HOME=/x \\\n\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
          },
        ],
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
      },
    );
  });

  test("K3 ignores a continuation absorbed outside the Service section", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content:
              "[Unit]\nDescription=x \\\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n[Service]\nEnvironment=HF_HOME=/x\n",
          },
        ],
      },
      async (fixture) => {
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("K4 refuses a continuation that ends the drop-in without a trailing newline", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=HF_HOME=/x \\\nLLAMACTL_ENGINE_SCOPE=off \\",
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("K5 joins a continuation with no whitespace around the backslash using a space", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironment=HF_HOME=/x\\\nLLAMACTL_ENGINE_SCOPE=off\n",
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("K6 refuses a CRLF drop-in whose Environment value continues on the next line", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\r\nEnvironment=HF_HOME=/x \\\r\nLLAMACTL_ENGINE_SCOPE=off\r\n",
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });
});

describe("install-systemd KillMode drop-in EnvironmentFile specifiers (#806)", () => {
  test("S1 expands %h before reading a drop-in EnvironmentFile", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironmentFile=%h/scope.env\n",
          },
        ],
      },
      async (fixture) => {
        const scopeEnv = join(fixture.tmp, "scope.env");
        writeFileSync(scopeEnv, "LLAMACTL_ENGINE_SCOPE=off\n");
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(scopeEnv);
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("S2 expands %h, %u, and %U after the optional EnvironmentFile dash", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironmentFile=-%h/%u-%U.env\n",
          },
        ],
      },
      async (fixture) => {
        const scopeEnv = join(fixture.tmp, "tester-501.env");
        writeFileSync(scopeEnv, "LLAMACTL_ENGINE_SCOPE=off\n");
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(scopeEnv);
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("S3 expands %t from XDG_RUNTIME_DIR before reading a drop-in EnvironmentFile", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironmentFile=%t/scope.env\n",
          },
        ],
      },
      async (fixture) => {
        const runtimeDir = join(fixture.tmp, "run");
        mkdirSync(runtimeDir, { recursive: true });
        fixture.deps.env["XDG_RUNTIME_DIR"] = runtimeDir;
        const scopeEnv = join(runtimeDir, "scope.env");
        writeFileSync(scopeEnv, "LLAMACTL_ENGINE_SCOPE=off\n");
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(scopeEnv);
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("S4 expands the literal-percent escape before reading a drop-in EnvironmentFile", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironmentFile=%h/100%%.env\n",
          },
        ],
      },
      async (fixture) => {
        const scopeEnv = join(fixture.tmp, "100%.env");
        writeFileSync(scopeEnv, "LLAMACTL_ENGINE_SCOPE=off\n");
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
        expect(stderr).toContain(scopeEnv);
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("S5 fails closed for an unresolvable EnvironmentFile specifier", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironmentFile=-%N/scope.env\n",
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("refusing --kill-mode=mixed");
        expect(stderr).toContain("%N/scope.env");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("S6 fails closed for %t when XDG_RUNTIME_DIR is unavailable", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironmentFile=%t/scope.env\n",
          },
        ],
      },
      async (fixture) => {
        const path = dropInPath(fixture.tmp, "10-scope.conf");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(1);
        const stderr = fixture.stderrChunks.join("");
        expect(stderr).toContain("refusing --kill-mode=mixed");
        expect(stderr).toContain("%t/scope.env");
        expect(stderr).toContain(path);
        expectNoInstallMutation(fixture);
      },
    );
  });

  test("G-S1 accepts an expanded drop-in EnvironmentFile that enables engine scopes", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironmentFile=%h/scope.env\n",
          },
        ],
      },
      async (fixture) => {
        writeFileSync(join(fixture.tmp, "scope.env"), "LLAMACTL_ENGINE_SCOPE=on\n");
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("G-S2 skips a resolvable but absent optional drop-in EnvironmentFile", async () => {
    await withInstallFixture(
      {
        cgroupProcs: "1000\n",
        dropIns: [
          {
            name: "10-scope.conf",
            content: "[Service]\nEnvironmentFile=-%h/missing.env\n",
          },
        ],
      },
      async (fixture) => {
        expect(existsSync(join(fixture.tmp, "missing.env"))).toBe(false);
        const code = await runMixedInstall(fixture);

        expect(code).toBe(0);
        expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
      },
    );
  });

  test("G-S3 reads an --env-file path literally because systemd escapes its percent signs", async () => {
    await withInstallFixture({ cgroupProcs: "1000\n" }, async (fixture) => {
      const literalEnvFile = join(fixture.tmp, "%u.env");
      const expandedIfWrong = join(fixture.tmp, "tester.env");
      writeFileSync(literalEnvFile, "LLAMACTL_ENGINE_SCOPE=on\n");
      writeFileSync(expandedIfWrong, "LLAMACTL_ENGINE_SCOPE=off\n");
      const code = await runMixedInstall(fixture, [`--env-file=${literalEnvFile}`]);

      expect(code).toBe(0);
      expect(readFileSync(fixture.unitPath, "utf8")).toContain("KillMode=mixed");
    });
  });
});
