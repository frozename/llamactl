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
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { generateInstallScript } from "../src/server/install-script.js";

const UNIT_NAME = "llamactl-agent.service";
const CONTROL_GROUP = `/user.slice/x/${UNIT_NAME}`;
const GUARD_HEADER = "# #806 phase 4: KillMode=mixed kills every process in the unit's cgroup.";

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

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function writeShims(fakeBin: string): void {
  writeExecutable(
    join(fakeBin, "uname"),
    `#!/bin/sh
if [ "$1" = "-sm" ]; then
  printf '%s\\n' "Linux x86_64"
elif [ "$1" = "-s" ]; then
  printf '%s\\n' "Linux"
else
  printf '%s\\n' "Linux"
fi
`,
  );

  writeExecutable(
    join(fakeBin, "systemctl"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_SYSTEMCTL_LOG"
case "$*" in
  *show-environment*)
    exit 0
    ;;
  *show*)
    count=0
    if [ -f "$FAKE_SHOW_COUNT" ]; then
      count=$(cat "$FAKE_SHOW_COUNT")
    fi
    count=$((count + 1))
    printf '%s\\n' "$count" > "$FAKE_SHOW_COUNT"
    mode="\${FAKE_SHOW_FIRST:-ok}"
    if [ "$count" -eq 2 ]; then
      mode="\${FAKE_SHOW_SECOND:-ok}"
    fi
    case "$mode" in
      fail)
        exit 1
        ;;
      notfound)
        printf '%s\\n' "LoadState=not-found"
        ;;
      nocg)
        printf '%s\\n' \\
          "LoadState=loaded" \\
          "ControlGroup="
        ;;
      *)
        printf '%s\\n' \\
          "LoadState=loaded" \\
          "ActiveState=active" \\
          "MainPID=4242" \\
          "ControlGroup=${CONTROL_GROUP}"
        ;;
    esac
    ;;
esac
exit 0
`,
  );

  writeExecutable(
    join(fakeBin, "sed"),
    `#!/bin/sh
real_sed=/usr/bin/sed
if [ ! -x "$real_sed" ]; then
  real_sed=/bin/sed
fi
if "$real_sed" --version >/dev/null 2>&1; then
  exec "$real_sed" "$@"
fi
if [ "$1" = "-i" ]; then
  shift
  exec "$real_sed" -i '' "$@"
fi
exec "$real_sed" "$@"
`,
  );

  writeExecutable(
    join(fakeBin, "curl"),
    `#!/bin/sh
args="$*"
printf '%s\\n' "$args" >> "$FAKE_CURL_LOG"
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    shift
    out="$1"
  fi
  shift
done
case "$args" in
  *"/artifacts/agent/"*)
    cat > "$out" <<'EOF'
#!/bin/sh
printf '%s\\n' '{"blob":"YmxvYg"}'
EOF
    ;;
  *"/register"*)
    printf '%s\\n' '{}' > "$out"
    if [ "$FAKE_JOIN" = "1" ]; then
      printf '7777\\n' >> "$FAKE_CGROUP_ROOT/user.slice/x/llamactl-agent.service/cgroup.procs"
    fi
    if [ "\${FAKE_REMOVE_SYSTEMCTL:-0}" = "1" ]; then
      rm -f "$FAKE_BIN/systemctl"
    fi
    printf '200'
    ;;
esac
`,
  );
}

// The tools the install script and its shims run besides the shims themselves.
// The systemctl-removal test links only these into its fake bin and runs with
// that dir as the whole PATH, so a host systemctl (/usr/bin/systemctl on a
// Linux runner) cannot stand in for the one the shim removed.
const ISOLATED_TOOLS = ["mkdir", "cat", "chmod", "dirname", "rm"];

function linkIsolatedTools(fakeBin: string): void {
  for (const tool of ISOLATED_TOOLS) {
    const source = ["/bin", "/usr/bin"].map((dir) => join(dir, tool)).find((p) => existsSync(p));
    if (source === undefined)
      throw new Error(`isolated PATH: ${tool} not found in /bin or /usr/bin`);
    symlinkSync(source, join(fakeBin, tool));
  }
}

function renderMixedInstallScript(cgroupRoot: string): string {
  const opts = {
    token: "tok",
    centralUrl: "http://central.test",
    nodeName: "n1",
    killMode: "mixed" as const,
    cgroupRoot,
  };
  return generateInstallScript(opts);
}

function readIfExists(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

interface RunInstallScriptOptions {
  fakeShowFirst?: "ok" | "fail";
  fakeShowSecond?: "ok" | "fail" | "notfound" | "nocg";
  /** The /register shim deletes the fake systemctl, and PATH is the fake bin
   *  alone, so the re-check finds no systemctl at all. */
  removeSystemctlDuringRegister?: boolean;
  /** A KM_SEEN value already in the script's environment. */
  inheritedKmSeen?: string;
}

function runInstallScript(
  joinDuringRegister: boolean,
  options: RunInstallScriptOptions = {},
): {
  exitCode: number;
  stderr: string;
  curlLog: string;
  systemctlLog: string;
  unitPath: string;
  systemctlPresent: boolean;
} {
  const cgroupRoot = makeTempDir("llamactl-install-cgroup-");
  const fakeBin = makeTempDir("llamactl-install-bin-");
  const home = makeTempDir("llamactl-install-home-");
  const installDir = join(home, "inst");
  const cgroupDir = join(cgroupRoot, "user.slice", "x", UNIT_NAME);
  mkdirSync(cgroupDir, { recursive: true });
  writeFileSync(join(cgroupDir, "cgroup.procs"), "4242\n");
  writeShims(fakeBin);
  const isolated = options.removeSystemctlDuringRegister === true;
  if (isolated) linkIsolatedTools(fakeBin);

  const systemctlLogPath = join(cgroupRoot, "systemctl.log");
  const curlLogPath = join(cgroupRoot, "curl.log");
  const showCountPath = join(cgroupRoot, "systemctl-show-count");
  const script = renderMixedInstallScript(cgroupRoot);
  const proc = Bun.spawnSync(["/bin/sh", "-c", script], {
    env: {
      PATH: isolated ? fakeBin : `${fakeBin}:/usr/bin:/bin`,
      FAKE_BIN: fakeBin,
      FAKE_REMOVE_SYSTEMCTL: isolated ? "1" : "0",
      ...(options.inheritedKmSeen !== undefined ? { KM_SEEN: options.inheritedKmSeen } : {}),
      HOME: home,
      LLAMACTL_INSTALL_DIR: installDir,
      LLAMACTL_AGENT_HOST: "127.0.0.1",
      FAKE_SYSTEMCTL_LOG: systemctlLogPath,
      FAKE_CURL_LOG: curlLogPath,
      FAKE_CGROUP_ROOT: cgroupRoot,
      FAKE_SHOW_COUNT: showCountPath,
      FAKE_SHOW_FIRST: options.fakeShowFirst ?? "ok",
      FAKE_SHOW_SECOND: options.fakeShowSecond ?? "ok",
      FAKE_JOIN: joinDuringRegister ? "1" : "0",
      USER: "tester",
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  return {
    exitCode: proc.exitCode,
    stderr: proc.stderr.toString(),
    curlLog: readIfExists(curlLogPath),
    systemctlLog: readIfExists(systemctlLogPath),
    unitPath: join(home, ".config", "systemd", "user", UNIT_NAME),
    systemctlPresent: existsSync(join(fakeBin, "systemctl")),
  };
}

describe("install script KillMode=mixed cgroup re-check (#806)", () => {
  test("R1: an engine joining during register blocks the unit write", () => {
    const result = runInstallScript(true);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("refusing KillMode=mixed");
    expect(result.stderr).toContain("pid 7777");
    expect(existsSync(result.unitPath)).toBe(false);
    expect(result.systemctlLog).not.toContain("daemon-reload");
    expect(result.systemctlLog).not.toContain("enable");
    expect(result.curlLog).toContain("/artifacts/agent/linux-x64");
    expect(result.curlLog).toContain("/register");
  });

  test("R2: a clean cgroup still installs", () => {
    const result = runInstallScript(false);

    expect(result.stderr).not.toContain("refusing KillMode=mixed");
    expect(existsSync(result.unitPath)).toBe(true);
    expect(readIfExists(result.unitPath)).toContain("KillMode=mixed");
  });

  test("R3: render ordering pins the post-register re-check", () => {
    const cgroupRoot = makeTempDir("llamactl-install-render-cgroup-");
    const mixed = renderMixedInstallScript(cgroupRoot);
    const firstGuard = mixed.indexOf(GUARD_HEADER);
    const secondGuard =
      firstGuard === -1 ? -1 : mixed.indexOf(GUARD_HEADER, firstGuard + GUARD_HEADER.length);
    const registeredEcho = mixed.indexOf('echo "llamactl install-agent: $NODE_NAME registered."');
    const linuxCase = mixed.indexOf("  Linux)");
    const unitWrite = mixed.indexOf('cat > "$UNIT_PATH"');

    expect(firstGuard).toBeGreaterThanOrEqual(0);
    expect(secondGuard).toBeGreaterThanOrEqual(0);
    expect(registeredEcho).toBeGreaterThanOrEqual(0);
    expect(linuxCase).toBeGreaterThanOrEqual(0);
    expect(unitWrite).toBeGreaterThanOrEqual(0);
    expect(secondGuard).toBeGreaterThan(registeredEcho);
    expect(secondGuard).toBeLessThan(unitWrite);
    expect(secondGuard).toBeGreaterThan(linuxCase);

    const explicitProcess = generateInstallScript({
      token: "tok",
      centralUrl: "http://central.test",
      nodeName: "n1",
      killMode: "process",
    });
    const implicitProcess = generateInstallScript({
      token: "tok",
      centralUrl: "http://central.test",
      nodeName: "n1",
    });
    expect(explicitProcess).not.toContain("refusing KillMode=mixed");
    expect(explicitProcess).toBe(implicitProcess);
  });

  test("R4: a systemctl failure on the re-check refuses the unit write", () => {
    const result = runInstallScript(false, { fakeShowSecond: "fail" });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("refusing KillMode=mixed");
    expect(result.stderr).toContain("could not re-read llamactl-agent.service");
    expect(existsSync(result.unitPath)).toBe(false);
    expect(result.systemctlLog).not.toContain("daemon-reload");
    expect(result.systemctlLog).not.toContain("enable");
    expect(result.curlLog).toContain("/register");
  });

  test("R5: a not-found unit on the re-check refuses the unit write", () => {
    const result = runInstallScript(false, { fakeShowSecond: "notfound" });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("refusing KillMode=mixed");
    expect(result.stderr).toContain("could not re-read llamactl-agent.service");
    expect(existsSync(result.unitPath)).toBe(false);
    expect(result.systemctlLog).not.toContain("daemon-reload");
    expect(result.systemctlLog).not.toContain("enable");
    expect(result.curlLog).toContain("/register");
  });

  test("R6: an empty control group on the re-check refuses the unit write", () => {
    const result = runInstallScript(false, { fakeShowSecond: "nocg" });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("refusing KillMode=mixed");
    expect(result.stderr).toContain("could not re-read llamactl-agent.service");
    expect(existsSync(result.unitPath)).toBe(false);
    expect(result.systemctlLog).not.toContain("daemon-reload");
    expect(result.systemctlLog).not.toContain("enable");
    expect(result.curlLog).toContain("/register");
  });

  test("R7: a unit missing from the first check still installs", () => {
    const result = runInstallScript(false, { fakeShowFirst: "fail", fakeShowSecond: "fail" });

    expect(result.exitCode).toBe(0);
    expect(existsSync(result.unitPath)).toBe(true);
    expect(readIfExists(result.unitPath)).toContain("KillMode=mixed");
    expect(result.stderr).not.toContain("refusing KillMode=mixed");
  });

  test("R8: process mode carries no mixed re-check machinery", () => {
    const implicitProcess = generateInstallScript({
      token: "tok",
      centralUrl: "http://central.test",
      nodeName: "n1",
    });
    const explicitProcess = generateInstallScript({
      token: "tok",
      centralUrl: "http://central.test",
      nodeName: "n1",
      killMode: "process",
    });

    expect(explicitProcess).toBe(implicitProcess);
    expect(implicitProcess).not.toContain("could not re-read");
    expect(implicitProcess).not.toContain("LLAMACTL_KM_");
  });

  test("R9: systemctl gone by the re-check refuses a unit the first check saw", () => {
    const result = runInstallScript(false, { removeSystemctlDuringRegister: true });

    expect(result.exitCode).toBe(1);
    expect(result.systemctlPresent).toBe(false);
    expect(result.systemctlLog.match(/(?:^|\s)show -p/gm)?.length).toBe(1);
    expect(result.stderr).toContain("refusing KillMode=mixed");
    expect(result.stderr).toContain("could not re-read llamactl-agent.service");
    expect(existsSync(result.unitPath)).toBe(false);
    expect(result.systemctlLog).not.toContain("daemon-reload");
    expect(result.systemctlLog).not.toContain("enable");
    expect(result.curlLog).toContain("/register");
  });

  test("R10: an inherited KM_SEEN=1 does not refuse a unit neither check saw", () => {
    const result = runInstallScript(false, {
      fakeShowFirst: "fail",
      fakeShowSecond: "fail",
      inheritedKmSeen: "1",
    });

    expect(result.stderr).not.toContain("refusing KillMode=mixed");
    expect(result.exitCode).toBe(0);
    expect(existsSync(result.unitPath)).toBe(true);
    expect(readIfExists(result.unitPath)).toContain("KillMode=mixed");
  });
});
