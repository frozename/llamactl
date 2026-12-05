// Part of #806: install-script KillMode=mixed guard reads the systemd user manager environment for LLAMACTL_ENGINE_SCOPE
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
const MANAGER_ENV_OFF = "HOME=/h\nLLAMACTL_ENGINE_SCOPE=off\n";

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
  return writeDropIn(makeTempDir("llamactl-killmode-manager-dropins-"), name, contents);
}

function writeEnvFile(contents: string): string {
  return writeDropIn(makeTempDir("llamactl-killmode-manager-envfile-"), "scope.env", contents);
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

function expectGuardPassed(result: ReturnType<typeof runKillModeGuard>): void {
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("GUARD_PASSED");
}

function expectManagerRefusal(result: ReturnType<typeof runKillModeGuard>): void {
  expect(result.exitCode).toBe(1);
  expect(result.stdout).not.toContain("GUARD_PASSED");
  expect(result.stderr).toContain("llamactl install-agent: refusing KillMode=mixed");
  expect(result.stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
  expect(result.stderr).toContain("systemd user manager environment");
  expect(result.stderr).toContain("systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE");
}

describe("renderSystemdKillModeGuard systemd user manager environment (#806)", () => {
  test("M1: refuses a loaded unit when the manager environment disables engine scopes", () => {
    const result = runKillModeGuard({ dropInPaths: [], managerEnv: MANAGER_ENV_OFF });

    expectManagerRefusal(result);
    expect(result.argsLog).toMatch(/(^|\s)--user show-environment(\s|$)/m);
  });

  test("M2: refuses a fresh install when the manager environment disables engine scopes", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      loadState: "not-found",
      managerEnv: MANAGER_ENV_OFF,
    });

    expectManagerRefusal(result);
  });

  test("M3: fails closed when the manager environment cannot be read", () => {
    const result = runKillModeGuard({ dropInPaths: [], managerCode: "1" });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("GUARD_PASSED");
    expect(result.stderr).toContain("cannot read the systemd user manager environment");
    expect(result.stderr).toContain("killMode=process");
  });

  test("M4: an Environment reset falls back to the manager environment", () => {
    const dir = makeTempDir("llamactl-killmode-manager-dropins-");
    const scopeOn = writeDropIn(
      dir,
      "10-scope-on.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\n",
    );
    const reset = writeDropIn(dir, "20-reset.conf", "[Service]\nEnvironment=\n");

    const result = runKillModeGuard({
      dropInPaths: [scopeOn, reset],
      managerEnv: MANAGER_ENV_OFF,
    });

    expectManagerRefusal(result);
  });

  test("M5: the last manager environment assignment wins", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=on\nLLAMACTL_ENGINE_SCOPE=off\n",
    });

    expectManagerRefusal(result);
  });

  test("M6: the mixed install script invokes show-environment once, in the first check only", () => {
    const mixed = generateInstallScript({
      token: "t",
      centralUrl: "https://c.lan",
      nodeName: "n1",
      killMode: "mixed",
    });
    expect(
      (mixed.match(/\$\(systemctl --user show-environment 2>\/dev\/null\)/g) ?? []).length,
    ).toBe(1);

    const processMode = generateInstallScript({
      token: "t",
      centralUrl: "https://c.lan",
      nodeName: "n1",
      killMode: "process",
    });
    expect(processMode).not.toContain("show-environment");
  });

  test("P1: a drop-in Environment=on overrides the manager environment", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn], managerEnv: MANAGER_ENV_OFF }));
  });

  test("P2: a drop-in EnvironmentFile=on overrides the manager environment", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=on\n");
    const dropIn = writeSingleDropIn("envfile.conf", `[Service]\nEnvironmentFile=${envPath}\n`);

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn], managerEnv: MANAGER_ENV_OFF }));
  });

  test("P3: an explicit empty scope value overrides the manager environment", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn], managerEnv: MANAGER_ENV_OFF }));
  });

  test("P4: a later manager environment on overrides an earlier off", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=off\nLLAMACTL_ENGINE_SCOPE=on\n",
    });

    expectGuardPassed(result);
  });

  test("P5: only exact lowercase off refuses", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=Off\n",
    });

    expectGuardPassed(result);
  });

  test("P6: lookalike manager environment keys do not count", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "XLLAMACTL_ENGINE_SCOPE=off\nLLAMACTL_ENGINE_SCOPE_X=off\n",
    });

    expectGuardPassed(result);
  });

  test("P7: deliberately keeps the first check's pass-through when the unit show fails", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: MANAGER_ENV_OFF,
      showCode: "1",
    });

    expectGuardPassed(result);
    expect(result.argsLog).not.toContain("show-environment");
  });

  test("P8: the re-check render contains no show-environment command or message text", () => {
    const guard = templates.renderSystemdKillModeGuard({ unitName: UNIT_NAME, recheck: true });

    expect(guard).not.toContain("show-environment");
  });

  test("P9: a manager environment without the scope key passes", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "HOME=/h\nPATH=/usr/bin\n",
    });

    expectGuardPassed(result);
  });
});
