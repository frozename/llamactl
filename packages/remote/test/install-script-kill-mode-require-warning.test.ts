// Part of #806: install-script KillMode=mixed guard warns unless LLAMACTL_ENGINE_SCOPE resolves to exactly require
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
const WARNING = "llamactl install-agent: warning: KillMode=mixed with LLAMACTL_ENGINE_SCOPE";
const WARNING_RENDER = "llamactl install-agent: warning: KillMode=mixed";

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
  return writeDropIn(makeTempDir("llamactl-killmode-require-dropins-"), name, contents);
}

function writeEnvFile(contents: string): string {
  return writeDropIn(makeTempDir("llamactl-killmode-require-envfile-"), "scope.env", contents);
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
  cgroupProcs?: string;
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
  writeFileSync(join(cgroupDir, "cgroup.procs"), opts.cgroupProcs ?? "4242\n");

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

describe("renderSystemdKillModeGuard require-scope warning (#806)", () => {
  test("W1: a fresh install with the scope unset warns toward require", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      loadState: "not-found",
      managerEnv: "HOME=/h\n",
    });

    expectGuardPassed(result);
    expect(result.stderr).toContain(`${WARNING} unset`);
    expect(result.stderr).toContain("LLAMACTL_ENGINE_SCOPE=require");
    expect(result.stderr).toContain("direct spawn inside the agent cgroup");
    expect(result.stderr).not.toContain("refusing");
  });

  test("W2: a manager environment value other than require warns", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=on\n",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(WARNING);
    expect(result.stderr).toContain("set in the systemd user manager environment");
  });

  test("W3: a drop-in value other than require overrides the manager and warns", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\n",
    );

    const result = runKillModeGuard({
      dropInPaths: [dropIn],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=require\n",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(WARNING);
    expect(result.stderr).toContain(`set by drop-in ${dropIn}`);
  });

  test("W4: an EnvironmentFile value other than require wins and warns", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=on\n");
    const dropIn = writeSingleDropIn(
      "envfile.conf",
      `[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=require\nEnvironmentFile=${envPath}\n`,
    );

    const result = runKillModeGuard({ dropInPaths: [dropIn] });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(WARNING);
    expect(result.stderr).toContain(`set by EnvironmentFile ${envPath} from drop-in ${dropIn}`);
  });

  test("W5: the require match is exact and does not case-fold", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=Require\n",
    );

    const result = runKillModeGuard({ dropInPaths: [dropIn] });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(WARNING);
  });

  test("W6: a failed unit show warns that the scope went unchecked", () => {
    const result = runKillModeGuard({ dropInPaths: [], showCode: "1" });

    expectGuardPassed(result);
    expect(result.stderr).toContain(`${WARNING} unchecked`);
    expect(result.stderr).toContain("systemctl --user show failed");
  });

  test("W7: the mixed install script renders one early warning-capable guard", () => {
    const mixed = generateInstallScript({
      token: "t",
      centralUrl: "https://c",
      nodeName: "n",
      killMode: "mixed",
    });
    const firstWarning = mixed.indexOf(WARNING_RENDER);
    const artifacts = mixed.indexOf("/artifacts/agent/");
    const recheckComment = mixed.indexOf("# Re-check the cgroup guard right before the unit write");

    expect(firstWarning).toBeGreaterThanOrEqual(0);
    expect(mixed.indexOf(WARNING_RENDER, firstWarning + WARNING_RENDER.length)).toBe(-1);
    expect(artifacts).toBeGreaterThanOrEqual(0);
    expect(recheckComment).toBeGreaterThanOrEqual(0);
    expect(firstWarning).toBeLessThan(artifacts);
    expect(firstWarning).toBeLessThan(recheckComment);

    const processMode = generateInstallScript({
      token: "t",
      centralUrl: "https://c",
      nodeName: "n",
    });
    expect(processMode).not.toContain("warning: KillMode=mixed");
  });

  // Passes at base 22eb662: exact require in the manager environment is not warning-worthy.
  test("N1: exact require in the manager environment does not warn", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=require\n",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("warning:");
  });

  // Passes at base 22eb662: exact require in a drop-in overrides a non-require manager value.
  test("N2: exact require in a drop-in overrides the manager without warning", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=require\n",
    );

    const result = runKillModeGuard({
      dropInPaths: [dropIn],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=on\n",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("warning:");
  });

  // Passes at base 22eb662: the EnvironmentFile parser must distinguish exact require from on.
  test("N3: exact require in an EnvironmentFile overrides a drop-in without warning", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=require\n");
    const dropIn = writeSingleDropIn(
      "envfile.conf",
      `[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\nEnvironmentFile=${envPath}\n`,
    );

    const result = runKillModeGuard({ dropInPaths: [dropIn] });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("warning:");
  });

  // Passes at base 22eb662: off remains a refusal, not a warning.
  test("N4: off in the manager environment still refuses without warning", () => {
    const result = runKillModeGuard({
      dropInPaths: [],
      managerEnv: "LLAMACTL_ENGINE_SCOPE=off\n",
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("refusing KillMode=mixed");
    expect(result.stderr).not.toContain("warning:");
  });

  // Passes at base 22eb662: the warning is emitted only after every refusal check has passed.
  test("N5: a stray cgroup process still refuses without warning", () => {
    const result = runKillModeGuard({ dropInPaths: [], cgroupProcs: "4242\n5555\n" });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("refusing KillMode=mixed");
    expect(result.stderr).not.toContain("warning:");
  });

  // Passes at base 22eb662: the pre-write re-check stays cgroup-only and never warns.
  test("N6: the re-check never warns", () => {
    const result = runKillModeGuard({ dropInPaths: [], recheck: true });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("warning:");
  });
});
