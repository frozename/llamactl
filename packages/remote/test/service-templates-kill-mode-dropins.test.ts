// Part of #806: install-script KillMode=mixed guard reads unit drop-ins for LLAMACTL_ENGINE_SCOPE=off
import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
const DROP_IN_REFUSAL = "llamactl install-agent: refusing KillMode=mixed";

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
  return writeDropIn(makeTempDir("llamactl-killmode-dropins-"), name, contents);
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
  loadState?: string;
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
  // Like systemctl show, only print DropInPaths when it is one of the
  // requested properties, so the guard has to ask for it.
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

// The guard must request the DropInPaths property; the fake systemctl only
// reports it when asked.
function expectDropInPathsRequested(result: ReturnType<typeof runKillModeGuard>): void {
  expect(result.argsLog).toMatch(/(^|\s)-p (\S*,)?DropInPaths(,\S*)?(\s|$)/m);
}

function expectScopeRefusal(result: ReturnType<typeof runKillModeGuard>, dropInPath: string): void {
  expectDropInPathsRequested(result);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).not.toContain("GUARD_PASSED");
  expect(result.stderr).toContain("refusing KillMode=mixed");
  expect(result.stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
  expect(result.stderr).toContain(dropInPath);
}

function writeEnvFile(contents: string): string {
  return writeDropIn(makeTempDir("llamactl-killmode-env-"), "scope.env", contents);
}

function expectEnvFileRefusal(
  result: ReturnType<typeof runKillModeGuard>,
  envPath: string,
  dropInPath: string,
): void {
  expectScopeRefusal(result, dropInPath);
  expect(result.stderr).toContain(envPath);
  expect(result.stderr).toContain("EnvironmentFile");
  expect(result.stderr).not.toContain("-" + envPath);
}

function expectGuardPassed(result: ReturnType<typeof runKillModeGuard>): void {
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("GUARD_PASSED");
}

describe("renderSystemdKillModeGuard unit drop-ins (#806)", () => {
  test("R1: refuses a drop-in setting LLAMACTL_ENGINE_SCOPE=off", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("R2: refuses a quoted multi-assignment Environment line containing scope off", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      '[Service]\nEnvironment="FOO=a b" "LLAMACTL_ENGINE_SCOPE=off"\n',
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("R3: refuses a spaced Environment assignment containing scope off", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment = LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("R4: applies drop-ins in DropInPaths order and reports the final off setting", () => {
    const dir = makeTempDir("llamactl-killmode-dropins-");
    const first = writeDropIn(dir, "a.conf", "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\n");
    const last = writeDropIn(dir, "b.conf", "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n");

    const result = runKillModeGuard({ dropInPaths: [first, last] });

    expectDropInPathsRequested(result);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("GUARD_PASSED");
    expect(result.stderr).toContain(DROP_IN_REFUSAL);
    expect(result.stderr).toContain(last);
    expect(result.stderr).not.toContain(first);
  });

  test("R5: refuses when systemd lists a drop-in that cannot be read", () => {
    const dir = makeTempDir("llamactl-killmode-dropins-");
    const missing = join(dir, "missing.conf");

    const result = runKillModeGuard({ dropInPaths: [missing] });

    expectDropInPathsRequested(result);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("GUARD_PASSED");
    expect(result.stderr).toContain("cannot read drop-in");
    expect(result.stderr).toContain(missing);
  });

  test("R7: a scope token inside a quoted multi-assignment does not override an earlier off", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      '[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\nEnvironment="X=a LLAMACTL_ENGINE_SCOPE=on"\n',
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("R8: refuses a scope token opening a quoted multi-assignment", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      '[Service]\nEnvironment="LLAMACTL_ENGINE_SCOPE=on X=a"\n',
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("R6: the mixed install script checks drop-ins once, before the download and re-check", () => {
    const mixed = generateInstallScript({
      token: "t",
      centralUrl: "https://c",
      nodeName: "n",
      killMode: "mixed",
    });
    const message = "cannot read drop-in";
    const firstMessage = mixed.indexOf(message);
    const download = mixed.indexOf("/artifacts/agent/");
    const recheck = mixed.indexOf("# Re-check the cgroup guard right before the unit write");

    expect(firstMessage).toBeGreaterThanOrEqual(0);
    expect(mixed.indexOf(message, firstMessage + message.length)).toBe(-1);
    expect(firstMessage).toBeLessThan(download);
    expect(firstMessage).toBeLessThan(recheck);

    const processMode = generateInstallScript({
      token: "t",
      centralUrl: "https://c",
      nodeName: "n",
      killMode: "process",
    });
    expect(processMode).not.toContain("DropInPaths");
  });

  test("G1: a later drop-in setting scope on overrides an earlier off", () => {
    const dir = makeTempDir("llamactl-killmode-dropins-");
    const first = writeDropIn(dir, "a.conf", "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n");
    const last = writeDropIn(dir, "b.conf", "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\n");

    expectGuardPassed(runKillModeGuard({ dropInPaths: [first, last] }));
  });

  test("G2: a later empty Environment assignment resets an earlier scope off", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\nEnvironment=\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G3: ignores a scope off assignment outside the Service section", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Unit]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G4: ignores commented scope off assignments", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\n#Environment=LLAMACTL_ENGINE_SCOPE=off\n;Environment=LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G5: matches only exact lowercase off", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=OFF\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G6: does not read drop-ins for a unit systemd does not report as loaded", () => {
    const dir = makeTempDir("llamactl-killmode-dropins-");
    const missing = join(dir, "missing.conf");

    expectGuardPassed(runKillModeGuard({ dropInPaths: [missing], loadState: "not-found" }));
  });

  test("G7: the re-check remains cgroup-only and ignores scope off drop-ins", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn], recheck: true }));
  });

  test("G8: does not match a longer variable name merely containing the scope key", () => {
    const dropIn = writeSingleDropIn(
      "engine-scope.conf",
      "[Service]\nEnvironment=XLLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });
});

describe("renderSystemdKillModeGuard drop-in EnvironmentFile (#806)", () => {
  test("E1: refuses an EnvironmentFile setting scope off", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn("envfile.conf", `[Service]\nEnvironmentFile=${envPath}\n`);

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("E2: refuses an optional EnvironmentFile exporting a quoted scope off", () => {
    const envPath = writeEnvFile('# note\nexport LLAMACTL_ENGINE_SCOPE="off"\n');
    const dropIn = writeSingleDropIn("envfile.conf", `[Service]\nEnvironmentFile=-${envPath}\n`);

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("E3: applies EnvironmentFile after Environment settings from later drop-ins", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=off\n");
    const dir = makeTempDir("llamactl-killmode-dropins-");
    const first = writeDropIn(dir, "10-a.conf", `[Service]\nEnvironmentFile=${envPath}\n`);
    const later = writeDropIn(
      dir,
      "20-b.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\n",
    );

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [first, later] }), envPath, first);
  });

  test("E4: refuses an EnvironmentFile with whitespace around its equals sign", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn("envfile.conf", `[Service]\nEnvironmentFile = ${envPath}\n`);

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("E5: an EnvironmentFile scope on overrides a drop-in Environment off", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=on\n");
    const dropIn = writeSingleDropIn(
      "envfile.conf",
      `[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\nEnvironmentFile=${envPath}\n`,
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("E6: refuses an EnvironmentFile with whitespace around the scope key's equals sign", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE = off\n");
    const dropIn = writeSingleDropIn("envfile.conf", `[Service]\nEnvironmentFile=${envPath}\n`);

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("E7: an empty EnvironmentFile drops a file scope on, so a drop-in Environment off applies again", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=on\n");
    const dropIn = writeSingleDropIn(
      "envfile.conf",
      `[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\nEnvironmentFile=${envPath}\nEnvironmentFile=\n`,
    );

    const result = runKillModeGuard({ dropInPaths: [dropIn] });

    expectScopeRefusal(result, dropIn);
    expect(result.stderr).toContain(`set by drop-in ${dropIn}`);
    expect(result.stderr).not.toContain("EnvironmentFile");
    expect(result.stderr).not.toContain(envPath);
  });

  test("G9: a later empty EnvironmentFile resets an earlier file setting scope off", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=off\n");
    const dir = makeTempDir("llamactl-killmode-dropins-");
    const first = writeDropIn(dir, "10-a.conf", `[Service]\nEnvironmentFile=${envPath}\n`);
    const later = writeDropIn(dir, "20-b.conf", "[Service]\nEnvironmentFile=\n");

    expectGuardPassed(runKillModeGuard({ dropInPaths: [first, later] }));
  });

  test("G10: skips a missing optional EnvironmentFile", () => {
    const envPath = join(makeTempDir("llamactl-killmode-env-"), "absent.env");
    const dropIn = writeSingleDropIn("envfile.conf", `[Service]\nEnvironmentFile=-${envPath}\n`);

    const result = runKillModeGuard({ dropInPaths: [dropIn] });

    expectGuardPassed(result);
    expect(result.stderr).not.toContain("refusing");
  });

  test("G11: ignores comments and uppercase OFF in EnvironmentFile contents", () => {
    const commentedEnvPath = writeEnvFile("# LLAMACTL_ENGINE_SCOPE=off\n");
    const commentedDropIn = writeSingleDropIn(
      "commented-envfile.conf",
      `[Service]\nEnvironmentFile=${commentedEnvPath}\n`,
    );
    const uppercaseEnvPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=OFF\n");
    const uppercaseDropIn = writeSingleDropIn(
      "uppercase-envfile.conf",
      `[Service]\nEnvironmentFile=${uppercaseEnvPath}\n`,
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [commentedDropIn] }));
    expectGuardPassed(runKillModeGuard({ dropInPaths: [uppercaseDropIn] }));
  });

  test("G12: ignores EnvironmentFile outside the Service section", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn("envfile.conf", `[Unit]\nEnvironmentFile=${envPath}\n`);

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G13: the re-check remains cgroup-only and ignores EnvironmentFile settings", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn("envfile.conf", `[Service]\nEnvironmentFile=${envPath}\n`);

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn], recheck: true }));
  });

  test("G14: does not read EnvironmentFile settings for a unit systemd does not report as loaded", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn("envfile.conf", `[Service]\nEnvironmentFile=${envPath}\n`);

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn], loadState: "not-found" }));
  });
});

describe("renderSystemdKillModeGuard drop-in line continuations (#806)", () => {
  test("C1: refuses scope off on a continuation of an Environment line", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=FOO=1 \\\n  LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("C2: refuses scope off when the value starts on the continuation line", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=\\\n  LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("C3: drops a comment line inside a continuation", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=FOO=1 \\\n# note\n  LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("C4: refuses an EnvironmentFile path on a continuation line", () => {
    const envPath = writeEnvFile("LLAMACTL_ENGINE_SCOPE=off\n");
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      `[Service]\nEnvironmentFile=\\\n  ${envPath}\n`,
    );

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("C5: a later continued value re-enables scopes", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\nEnvironment=FOO=1 \\\n  LLAMACTL_ENGINE_SCOPE=on\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("C6: refuses scope off across a CRLF continuation", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\r\nEnvironment=FOO=1 \\\r\n  LLAMACTL_ENGINE_SCOPE=off\r\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("C7: an odd run of three backslashes is a continuation", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=FOO=a\\\\\\\n  LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("K1: an even run of two backslashes is not a continuation", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=FOO=a\\\\\nLLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("K2: an empty line ends a continuation", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=FOO=1 \\\n\nLLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("K3: a Unit continuation does not pull Environment into the Service section", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Unit]\nDescription=x \\\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n[Service]\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("K4: the re-check stays cgroup-only and ignores the C1 drop-in", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=FOO=1 \\\n  LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn], recheck: true }));
  });

  test("K5: a backslash followed by trailing whitespace is not a continuation", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=FOO=1 \\ \nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("K6: a comment line ending in a backslash never opens a continuation", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\n# note \\\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("C8: refuses scope off on a final line ending in a backslash with no newline", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\\",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("C9: a continuation line without leading whitespace joins with a space", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=FOO=1\\\nLLAMACTL_ENGINE_SCOPE=off\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });

  test("C10: joins a continuation in a later drop-in", () => {
    const dir = makeTempDir("llamactl-killmode-dropins-");
    const first = writeDropIn(dir, "10-a.conf", "[Service]\nEnvironment=FOO=1\n");
    const later = writeDropIn(
      dir,
      "20-b.conf",
      "[Service]\nEnvironment=FOO=1 \\\n  LLAMACTL_ENGINE_SCOPE=off\n",
    );

    const result = runKillModeGuard({ dropInPaths: [first, later] });

    expectScopeRefusal(result, later);
    expect(result.stderr).not.toContain(first);
  });

  test("C11: flushes a pending continuation at the end of the file", () => {
    const dropIn = writeSingleDropIn(
      "continuation.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off \\\n",
    );

    expectScopeRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), dropIn);
  });
});

function serviceManagersSection(): string {
  const doc = readFileSync(resolve(import.meta.dir, "../../../docs/self-update.md"), "utf8");
  const start = doc.indexOf("## Service managers");
  const end = doc.indexOf("## Configuration", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return doc.slice(start, end).replaceAll(/\s+/g, " ");
}

describe("install-script drop-in documentation (#806)", () => {
  test("D1: documents that the install script reads drop-ins before the download", () => {
    expect(serviceManagersSection()).toContain(
      "the script also reads the drop-ins systemd lists for a loaded unit before the download",
    );
  });

  test("D2: documents that the install script reads EnvironmentFile settings", () => {
    expect(serviceManagersSection()).toContain(
      "It also reads the files those drop-ins name in `EnvironmentFile=` settings, after every `Environment=` setting, and refuses when one of them leaves `LLAMACTL_ENGINE_SCOPE=off`; it skips a file it cannot read, like `agent install-systemd`.",
    );
    expect(serviceManagersSection()).not.toContain("it does not read `EnvironmentFile=` settings");
  });
});
