// Part of #806: install-script KillMode=mixed guard reads drop-in EnvironmentFile contents with systemd's env-file grammar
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
  return writeDropIn(makeTempDir("llamactl-killmode-grammar-dropins-"), name, contents);
}

function writeEnvFile(contents: string): string {
  return writeDropIn(makeTempDir("llamactl-killmode-env-"), "scope.env", contents);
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
  extraBin?: Record<string, string>;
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

  for (const [name, contents] of Object.entries(opts.extraBin ?? {})) {
    const path = join(fakeBin, name);
    writeFileSync(path, contents);
    chmodSync(path, 0o755);
  }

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

function expectEnvFileRefusal(
  result: ReturnType<typeof runKillModeGuard>,
  envPath: string,
  dropIn: string,
): void {
  expect(result.exitCode).toBe(1);
  expect(result.stdout).not.toContain("GUARD_PASSED");
  expect(result.stderr).toContain("refusing KillMode=mixed");
  expect(result.stderr).toContain("LLAMACTL_ENGINE_SCOPE=off");
  expect(result.stderr).toContain("EnvironmentFile");
  expect(result.stderr).toContain(envPath);
  expect(result.stderr).toContain(`from drop-in ${dropIn}`);
}

function expectGuardPassed(result: ReturnType<typeof runKillModeGuard>): void {
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("GUARD_PASSED");
}

function envFileDropIn(contents: string): { dropIn: string; envPath: string } {
  const envPath = writeEnvFile(contents);
  const dropIn = writeSingleDropIn("envfile.conf", `[Service]\nEnvironmentFile=${envPath}\n`);
  return { dropIn, envPath };
}

describe("renderSystemdKillModeGuard EnvironmentFile env-file grammar (#806)", () => {
  test("G1: an escaped backslash is not a continuation", () => {
    const { dropIn } = envFileDropIn("LLAMACTL_ENGINE_SCOPE=off\\\\\nFOO=1\n");

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G2: a quoted value spans lines", () => {
    const { dropIn } = envFileDropIn('LLAMACTL_ENGINE_SCOPE="o\nff"\n');

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G3: a comment ending in a backslash does not swallow the next line", () => {
    const { dropIn, envPath } = envFileDropIn("# note \\\nLLAMACTL_ENGINE_SCOPE=off\n");

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("G4: an unterminated quote before a newline keeps that newline in the value", () => {
    const { dropIn } = envFileDropIn('LLAMACTL_ENGINE_SCOPE="off\n');

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G5: whitespace before an unquoted backslash is kept", () => {
    const { dropIn } = envFileDropIn("LLAMACTL_ENGINE_SCOPE=off \\\n\n");

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G6: CRLF still terminates a scope off assignment", () => {
    const { dropIn, envPath } = envFileDropIn("LLAMACTL_ENGINE_SCOPE=off\r\n");

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("G7: export and whitespace around equals still assign scope off", () => {
    const { dropIn, envPath } = envFileDropIn("  export LLAMACTL_ENGINE_SCOPE = off  \n");

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("G8: uppercase OFF does not disable engine scopes", () => {
    const { dropIn } = envFileDropIn("LLAMACTL_ENGINE_SCOPE=OFF\n");

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G9: a last empty assignment wins", () => {
    const { dropIn } = envFileDropIn("LLAMACTL_ENGINE_SCOPE=off\nLLAMACTL_ENGINE_SCOPE=\n");

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn] }));
  });

  test("G10: the re-check remains cgroup-only", () => {
    const { dropIn } = envFileDropIn("LLAMACTL_ENGINE_SCOPE=\\\noff\n");

    expectGuardPassed(runKillModeGuard({ dropInPaths: [dropIn], recheck: true }));
  });

  test("R1: refuses scope off continued before its value", () => {
    const { dropIn, envPath } = envFileDropIn("LLAMACTL_ENGINE_SCOPE=\\\noff\n");

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("R2: refuses scope off continued in the middle of its value", () => {
    const { dropIn, envPath } = envFileDropIn("LLAMACTL_ENGINE_SCOPE=of\\\nf\n");

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("R3: refuses an unquoted escape decoding to scope off", () => {
    const { dropIn, envPath } = envFileDropIn("LLAMACTL_ENGINE_SCOPE=o\\ff\n");

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("R4: refuses partial quoting that concatenates to scope off", () => {
    const doubleQuoted = envFileDropIn('LLAMACTL_ENGINE_SCOPE="of"f\n');
    const singleQuoted = envFileDropIn("LLAMACTL_ENGINE_SCOPE='o'ff\n");
    const doubleResult = runKillModeGuard({ dropInPaths: [doubleQuoted.dropIn] });
    const singleResult = runKillModeGuard({ dropInPaths: [singleQuoted.dropIn] });

    expectEnvFileRefusal(doubleResult, doubleQuoted.envPath, doubleQuoted.dropIn);
    expectEnvFileRefusal(singleResult, singleQuoted.envPath, singleQuoted.dropIn);
  });

  test("R5: refuses scope off after a bare carriage return ends the prior line", () => {
    const { dropIn, envPath } = envFileDropIn("FOO=1\rLLAMACTL_ENGINE_SCOPE=off\n");

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("R6: a continued FOO value keeps the earlier scope off assignment in force", () => {
    const { dropIn, envPath } = envFileDropIn(
      "LLAMACTL_ENGINE_SCOPE=off\nFOO=bar\\\nLLAMACTL_ENGINE_SCOPE=on\n",
    );

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("R7: an unterminated quote at EOF still assigns scope off", () => {
    const { dropIn, envPath } = envFileDropIn('LLAMACTL_ENGINE_SCOPE="off');

    expectEnvFileRefusal(runKillModeGuard({ dropInPaths: [dropIn] }), envPath, dropIn);
  });

  test("R8: refuses closed when the env file cannot be parsed", () => {
    const { dropIn, envPath } = envFileDropIn("LLAMACTL_ENGINE_SCOPE=on\n");
    const result = runKillModeGuard({
      dropInPaths: [dropIn],
      extraBin: { awk: "#!/bin/sh\nexit 2\n" },
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("GUARD_PASSED");
    expect(result.stderr).toContain("refusing KillMode=mixed");
    expect(result.stderr).toContain(`cannot parse EnvironmentFile ${envPath}`);
    expect(result.stderr).toContain(`from drop-in ${dropIn}`);
  });
});
