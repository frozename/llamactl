// Part of #806: install-script KillMode=mixed warns when LLAMACTL_ENGINE_SCOPE is not require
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
import { generateInstallScript } from "../src/server/install-script.js";
import * as templates from "../src/server/service-templates.js";

const UNIT_NAME = "llamactl-agent.service";
const CONTROL_GROUP = `/user.slice/x/${UNIT_NAME}`;
const WARNING_PREFIX = "llamactl install-agent: warning: KillMode=mixed with LLAMACTL_ENGINE_SCOPE";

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
  return writeDropIn(makeTempDir("llamactl-killmode-warning-dropins-"), name, contents);
}

function writeEnvFile(contents: string): string {
  return writeDropIn(makeTempDir("llamactl-killmode-warning-envfile-"), "scope.env", contents);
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
  managerEnv?: string;
  managerCode?: string;
  loadState?: string;
  showCode?: string;
  recheck?: boolean;
  extraPids?: string[];
}

function runKillModeGuard(opts: KillModeGuardRun): {
  exitCode: number;
  stdout: string;
  stderr: string;
  argsLog: string;
} {
  const cgroupRoot = makeTempDir("llamactl-killmode-cgroup-");
  const fakeBin = makeTempDir("llamactl-killmode-bin-");
  const argsLog = join(cgroupRoot, "systemctl-args.log");
  const systemctlPath = join(fakeBin, "systemctl");
  writeFileSync(
    systemctlPath,
    [
      "#!/bin/sh",
      'printf \'%s\\n\' "$*" >> "$FAKE_ARGS_LOG"',
      'case " $* " in',
      '  *" show-environment "*)',
      "    printf '%s' \"$FAKE_MANAGER_ENV\"",
      '    exit "${FAKE_MANAGER_CODE:-0}"',
      "    ;;",
      "esac",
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

  const cgroupDir = join(cgroupRoot, "user.slice", "x", UNIT_NAME);
  mkdirSync(cgroupDir, { recursive: true });
  const cgroupPids = ["4242", ...(opts.extraPids ?? [])];
  writeFileSync(join(cgroupDir, "cgroup.procs"), `${cgroupPids.join("\n")}\n`);

  const guard = templates.renderSystemdKillModeGuard({
    unitName: UNIT_NAME,
    cgroupRoot,
    ...(opts.recheck !== undefined ? { recheck: opts.recheck } : {}),
  });
  const proc = Bun.spawnSync(["sh", "-c", "set -eu\n" + guard + "\necho GUARD_PASSED"], {
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      FAKE_SHOW: fakeShow(opts.dropInPaths, opts.loadState),
      FAKE_SHOW_CODE: opts.showCode ?? "0",
      FAKE_MANAGER_ENV: opts.managerEnv ?? "",
      FAKE_MANAGER_CODE: opts.managerCode ?? "0",
      FAKE_ARGS_LOG: argsLog,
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

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function expectGuardPassed(result: ReturnType<typeof runKillModeGuard>): void {
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("GUARD_PASSED");
}

function expectScopeWarning(result: ReturnType<typeof runKillModeGuard>): void {
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("GUARD_PASSED");
  expect(occurrences(result.stderr, WARNING_PREFIX)).toBe(1);
  expect(result.stderr).toContain("LLAMACTL_ENGINE_SCOPE=require");
  expect(result.stderr).not.toContain("refusing");
  expect(result.stdout).not.toContain("warning:");
}

function expectNoScopeWarning(result: ReturnType<typeof runKillModeGuard>): void {
  expect(result.stderr).not.toContain(WARNING_PREFIX);
}

describe("renderSystemdKillModeGuard require-scope warning (#806)", () => {
  test("W1: warns on a fresh install when the scope is unset", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      loadState: "not-found",
      managerEnv: "HOME=/h\n",
    });

    expectScopeWarning(result);
    expect(result.stderr).toContain("LLAMACTL_ENGINE_SCOPE unset");
  });

  test("W2: warns when the manager environment sets a non-require scope", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=on\n",
    });

    expectScopeWarning(result);
    expect(result.stderr).toContain("systemd user manager environment");
  });

  test("W3: warns when a drop-in overrides a require manager scope with a non-require value", () => {
    const dropInPath = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\n",
    );

    const result = runKillModeGuard({
      dropInPaths: [dropInPath],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=require\n",
    });

    expectScopeWarning(result);
    expect(result.stderr).toContain(`drop-in ${dropInPath}`);
  });

  test("W4: warns when an EnvironmentFile overrides Environment= with a non-exact scope", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=required\n");
    const dropInPath = writeSingleDropIn(
      "envfile.conf",
      `[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=require\nEnvironmentFile=${envPath}\n`,
    );

    const result = runKillModeGuard({
      dropInPaths: [dropInPath],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=require\n",
    });

    expectScopeWarning(result);
    expect(result.stderr).toContain(`EnvironmentFile ${envPath} from drop-in ${dropInPath}`);
  });

  test("W5: warns for an uppercase REQUIRE manager scope without case folding", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=REQUIRE\n",
    });

    expectScopeWarning(result);
    expect(result.stderr).toContain("systemd user manager environment");
  });

  test("W6: warns for an explicitly empty drop-in scope", () => {
    const dropInPath = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=\n",
    );

    const result = runKillModeGuard({
      dropInPaths: [dropInPath],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=require\n",
    });

    expectScopeWarning(result);
    expect(result.stderr).toContain(`drop-in ${dropInPath}`);
  });

  test("W7: only the mixed install-script render carries the warning, exactly once", () => {
    const mixed = generateInstallScript({
      token: "t",
      centralUrl: "https://c.lan",
      nodeName: "n1",
      killMode: "mixed",
    });

    expect(occurrences(mixed, WARNING_PREFIX)).toBe(1);

    const processMode = generateInstallScript({
      token: "t",
      centralUrl: "https://c.lan",
      nodeName: "n1",
      killMode: "process",
    });
    expect(processMode).not.toContain("warning: KillMode=mixed");
  });

  test("G1: stays quiet for a require manager scope on a loaded unit", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=require\n",
    });

    expectGuardPassed(result);
    expectNoScopeWarning(result);
  });

  test("G2: stays quiet for a require manager scope on a fresh install", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      loadState: "not-found",
      managerEnv: "LLAMACTL_ENGINE_SCOPE=require\n",
    });

    expectGuardPassed(result);
    expectNoScopeWarning(result);
  });

  test("G3: stays quiet when a drop-in scope require overrides the manager", () => {
    const dropInPath = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=require\n",
    );

    const result = runKillModeGuard({
      dropInPaths: [dropInPath],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=on\n",
    });

    expectGuardPassed(result);
    expectNoScopeWarning(result);
  });

  test("G4: stays quiet for a quoted require scope in an EnvironmentFile", () => {
    const envPath = writeEnvFile('LLAMACTL_ENGINE_SCOPE="require"\n');
    const dropInPath = writeSingleDropIn(
      "envfile.conf",
      `[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\nEnvironmentFile=${envPath}\n`,
    );

    const result = runKillModeGuard({
      dropInPaths: [dropInPath],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=on\n",
    });

    expectGuardPassed(result);
    expectNoScopeWarning(result);
  });

  test("G5: stays quiet when an Environment reset falls back to a require manager scope", () => {
    const dir = makeTempDir("llamactl-killmode-warning-dropins-");
    const scopeOn = writeDropIn(
      dir,
      "10-on.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\n",
    );
    const reset = writeDropIn(dir, "20-reset.conf", "[Service]\nEnvironment=\n");

    const result = runKillModeGuard({
      dropInPaths: [scopeOn, reset],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=require\n",
    });

    expectGuardPassed(result);
    expectNoScopeWarning(result);
  });

  test("G6: refuses an extra cgroup process before considering the warning", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      extraPids: ["5151"],
      managerEnv: "HOME=/h\n",
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("refusing KillMode=mixed");
    expect(result.stderr).toContain("pid 5151");
    expectNoScopeWarning(result);
  });

  test("G7: keeps the manager-scope off refusal quiet", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=off\n",
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("refusing KillMode=mixed");
    expect(result.stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
    expectNoScopeWarning(result);
  });

  test("G8: keeps the unknown scope quiet when the unit show fails", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "HOME=/h\n",
      showCode: "1",
    });

    expectGuardPassed(result);
    expectNoScopeWarning(result);
  });

  test("G9: the re-check render carries neither warning text nor warning state", () => {
    const guard = templates.renderSystemdKillModeGuard({ unitName: UNIT_NAME, recheck: true });

    expect(guard).not.toContain("warning:");
    expect(guard).not.toContain("KM_WSCOPE");
  });
});
