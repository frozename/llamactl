// Part of #806: install-script KillMode=mixed guard expands systemd specifiers in drop-in EnvironmentFile= paths
import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";
import * as templates from "../src/server/service-templates.js";

const UNIT_NAME = "llamactl-agent.service";
const CONTROL_GROUP = `/user.slice/x/${UNIT_NAME}`;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeDropIn(dir: string, name: string, contents: string): string {
  const path = join(dir, name);
  writeFileSync(path, contents);
  return path;
}

function writeSingleDropIn(name: string, contents: string): string {
  return writeDropIn(makeTempDir("llamactl-killmode-specifier-dropins-"), name, contents);
}

function fakeShow(dropInPaths: string[], loadState = "loaded"): string {
  const activeState = loadState === "loaded" ? "active" : "inactive";
  const mainPid = loadState === "loaded" ? "4242" : "0";
  return [
    `LoadState=${loadState}`,
    `ActiveState=${activeState}`,
    `MainPID=${mainPid}`,
    `ControlGroup=${CONTROL_GROUP}`,
    `DropInPaths=${dropInPaths.join(" ")}`,
  ].join("\n");
}

interface KillModeGuardRun {
  dropInPaths: string[];
  homeDir?: string;
  loadState?: string;
  recheck?: boolean;
  runtimeDir?: string | null;
}

function runKillModeGuard(opts: KillModeGuardRun): {
  exitCode: number;
  stdout: string;
  stderr: string;
  argsLog: string;
} {
  const cgroupRoot = makeTempDir("llamactl-killmode-cgroup-");
  const fakeBin = makeTempDir("llamactl-killmode-bin-");
  const homeDir = opts.homeDir ?? makeTempDir("llamactl-killmode-home-");
  const runtimeDir =
    opts.runtimeDir === null
      ? null
      : (opts.runtimeDir ?? makeTempDir("llamactl-killmode-runtime-"));
  const argsLog = join(cgroupRoot, "systemctl-args.log");
  const systemctlPath = join(fakeBin, "systemctl");
  writeFileSync(
    systemctlPath,
    [
      "#!/bin/sh",
      'printf \'%s\\n\' "$*" >> "$FAKE_ARGS_LOG"',
      "want=0",
      'prev=""',
      'for arg in "$@"; do',
      '  props=""',
      '  if [ "$prev" = "-p" ] || [ "$prev" = "--property" ]; then props=$arg; fi',
      '  case "$arg" in --property=*) props=${arg#--property=} ;; esac',
      '  case ",$props," in *,DropInPaths,*) want=1 ;; esac',
      "  prev=$arg",
      "done",
      'if [ "$want" = 1 ]; then',
      "  printf '%s\\n' \"$FAKE_SHOW\"",
      "else",
      "  printf '%s\\n' \"$FAKE_SHOW\" | grep -v '^DropInPaths=' || true",
      "fi",
      'exit "${FAKE_SHOW_CODE:-0}"',
      "",
    ].join("\n"),
  );
  chmodSync(systemctlPath, 0o755);

  const idPath = join(fakeBin, "id");
  writeFileSync(
    idPath,
    [
      "#!/bin/sh",
      'if [ "$*" = "-u" ]; then',
      "  printf '%s\\n' 4321",
      'elif [ "$*" = "-un" ] || [ "$*" = "-u -n" ]; then',
      "  printf '%s\\n' fakeuser",
      "else",
      "  printf '%s\\n' 'uid=4321(fakeuser)'",
      "fi",
      "",
    ].join("\n"),
  );
  chmodSync(idPath, 0o755);

  const cgroupDir = join(cgroupRoot, "user.slice", "x", UNIT_NAME);
  mkdirSync(cgroupDir, { recursive: true });
  writeFileSync(join(cgroupDir, "cgroup.procs"), "4242\n");

  const guard = templates.renderSystemdKillModeGuard({
    unitName: UNIT_NAME,
    cgroupRoot,
    ...(opts.recheck !== undefined ? { recheck: opts.recheck } : {}),
  });
  const proc = Bun.spawnSync(["sh", "-c", "set -eu\n" + guard + "\necho GUARD_PASSED"], {
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      FAKE_SHOW: fakeShow(opts.dropInPaths, opts.loadState),
      FAKE_SHOW_CODE: "0",
      FAKE_ARGS_LOG: argsLog,
      HOME: homeDir,
      USER: "fakeuser",
      ...(runtimeDir === null ? {} : { XDG_RUNTIME_DIR: runtimeDir }),
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    argsLog: existsSync(argsLog) ? readFileSync(argsLog, "utf8") : "",
  };
}

function expectDropInPathsRequested(result: ReturnType<typeof runKillModeGuard>): void {
  expect(result.argsLog).toMatch(/(^|\s)-p (\S*,)?DropInPaths(,\S*)?(\s|$)/m);
}

function expectExpandedEnvFileRefusal(
  result: ReturnType<typeof runKillModeGuard>,
  envPath: string,
  dropInPath: string,
): void {
  expectDropInPathsRequested(result);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).not.toContain("GUARD_PASSED");
  expect(result.stderr).toContain("refusing KillMode=mixed");
  expect(result.stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
  expect(result.stderr).toContain("EnvironmentFile");
  expect(result.stderr).toContain(envPath);
  expect(result.stderr).toContain(dropInPath);
}

function expectUnresolvedSpecifierRefusal(
  result: ReturnType<typeof runKillModeGuard>,
  rawPath: string,
  dropInPath: string,
): void {
  expectDropInPathsRequested(result);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).not.toContain("GUARD_PASSED");
  expect(result.stderr).toContain("refusing KillMode=mixed");
  expect(result.stderr).toContain(rawPath);
  expect(result.stderr).toContain(dropInPath);
}

function expectGuardPassed(result: ReturnType<typeof runKillModeGuard>): void {
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("GUARD_PASSED");
}

describe("renderSystemdKillModeGuard EnvironmentFile systemd specifiers (#806)", () => {
  test("S1: expands %h before reading an EnvironmentFile", () => {
    const homeDir = makeTempDir("llamactl-killmode-home-");
    const envPath = join(homeDir, "scope.env");
    writeFileSync(envPath, "LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn("envfile.conf", "[Service]\nEnvironmentFile=%h/scope.env\n");

    expectExpandedEnvFileRefusal(
      runKillModeGuard({ dropInPaths: [dropIn], homeDir }),
      envPath,
      dropIn,
    );
  });

  test("S2: expands %t to XDG_RUNTIME_DIR before reading an optional EnvironmentFile", () => {
    const runtimeDir = makeTempDir("llamactl-killmode-runtime-");
    const envDir = join(runtimeDir, "llamactl");
    mkdirSync(envDir, { recursive: true });
    const envPath = join(envDir, "scope.env");
    writeFileSync(envPath, "LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn(
      "envfile.conf",
      "[Service]\nEnvironmentFile=-%t/llamactl/scope.env\n",
    );

    expectExpandedEnvFileRefusal(
      runKillModeGuard({ dropInPaths: [dropIn], runtimeDir }),
      envPath,
      dropIn,
    );
  });

  test("S3: expands %u and %U in an EnvironmentFile path", () => {
    const homeDir = makeTempDir("llamactl-killmode-home-");
    const envPath = join(homeDir, "fakeuser-4321.env");
    writeFileSync(envPath, "LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn("envfile.conf", "[Service]\nEnvironmentFile=%h/%u-%U.env\n");

    expectExpandedEnvFileRefusal(
      runKillModeGuard({ dropInPaths: [dropIn], homeDir }),
      envPath,
      dropIn,
    );
  });

  test("S4: expands %% to one literal percent without re-expansion", () => {
    const envDir = makeTempDir("llamactl-killmode-env-");
    const envPath = join(envDir, "a%h.env");
    writeFileSync(envPath, "LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn(
      "envfile.conf",
      `[Service]\nEnvironmentFile=${envDir}/a%%h.env\n`,
    );

    expectExpandedEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("S5: expands empty instance specifiers %i and %I", () => {
    const envDir = makeTempDir("llamactl-killmode-env-");
    const envPath = join(envDir, "scope.env");
    writeFileSync(envPath, "LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn(
      "envfile.conf",
      `[Service]\nEnvironmentFile=${envDir}/scope%i%I.env\n`,
    );

    expectExpandedEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("S6: fails closed on the unsupported %N specifier", () => {
    const dropIn = writeSingleDropIn("envfile.conf", "[Service]\nEnvironmentFile=-%N/scope.env\n");

    expectUnresolvedSpecifierRefusal(
      runKillModeGuard({ dropInPaths: [dropIn] }),
      "%N/scope.env",
      dropIn,
    );
  });

  test("S7: fails closed on %t when XDG_RUNTIME_DIR is absent", () => {
    const dropIn = writeSingleDropIn("envfile.conf", "[Service]\nEnvironmentFile=-%t/scope.env\n");

    expectUnresolvedSpecifierRefusal(
      runKillModeGuard({ dropInPaths: [dropIn], runtimeDir: null }),
      "%t/scope.env",
      dropIn,
    );
  });

  test("S8: an expanded EnvironmentFile scope on applies after Environment=off", () => {
    const homeDir = makeTempDir("llamactl-killmode-home-");
    const envPath = join(homeDir, "on.env");
    writeFileSync(envPath, "LLAMACTL_ENGINE_SCOPE=on\n");
    const dropInDir = makeTempDir("llamactl-killmode-specifier-dropins-");
    const first = writeDropIn(
      dropInDir,
      "10-a.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
    );
    const second = writeDropIn(dropInDir, "20-b.conf", "[Service]\nEnvironmentFile=%h/on.env\n");

    expectGuardPassed(runKillModeGuard({ dropInPaths: [first, second], homeDir }));
  });

  test("G1: skips a missing optional EnvironmentFile after %h expansion", () => {
    const homeDir = makeTempDir("llamactl-killmode-home-");
    const dropIn = writeSingleDropIn(
      "envfile.conf",
      "[Service]\nEnvironmentFile=-%h/missing.env\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn], homeDir }));
  });

  test("G2: never evaluates command substitutions inside an EnvironmentFile path", () => {
    const dollarHomeDir = makeTempDir("llamactl-killmode-home-");
    const backtickHomeDir = makeTempDir("llamactl-killmode-home-");
    const sentinelDir = makeTempDir("llamactl-killmode-sentinel-");
    const sentinel = join(sentinelDir, "created");
    const dollarDropIn = writeSingleDropIn(
      "dollar-envfile.conf",
      `[Service]\nEnvironmentFile=-%h/$(touch ${sentinel}).env\n`,
    );
    const backtickDropIn = writeSingleDropIn(
      "backtick-envfile.conf",
      `[Service]\nEnvironmentFile=-%h/\`touch ${sentinel}\`.env\n`,
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dollarDropIn], homeDir: dollarHomeDir }));
    expectGuardPassed(
      runKillModeGuard({ dropInPaths: [backtickDropIn], homeDir: backtickHomeDir }),
    );
    expect(existsSync(sentinel)).toBe(false);
  });

  test("G3: the re-check remains cgroup-only and ignores the S1 drop-in", () => {
    const homeDir = makeTempDir("llamactl-killmode-home-");
    writeFileSync(join(homeDir, "scope.env"), "LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn("envfile.conf", "[Service]\nEnvironmentFile=%h/scope.env\n");

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn], homeDir, recheck: true }));
  });

  test("G4: an absolute EnvironmentFile path without specifiers still refuses scope off", () => {
    const envDir = makeTempDir("llamactl-killmode-env-");
    const envPath = join(envDir, "scope.env");
    writeFileSync(envPath, "LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn("envfile.conf", `[Service]\nEnvironmentFile=${envPath}\n`);

    expectExpandedEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });
});
