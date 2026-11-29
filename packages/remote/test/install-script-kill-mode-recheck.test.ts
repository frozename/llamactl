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
  *show*)
    printf '%s\\n' \\
      "LoadState=loaded" \\
      "ActiveState=active" \\
      "MainPID=4242" \\
      "ControlGroup=${CONTROL_GROUP}"
    ;;
esac
exit 0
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
    printf '200'
    ;;
esac
`,
  );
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

function runInstallScript(joinDuringRegister: boolean): {
  exitCode: number;
  stderr: string;
  curlLog: string;
  systemctlLog: string;
  unitPath: string;
} {
  const cgroupRoot = makeTempDir("llamactl-install-cgroup-");
  const fakeBin = makeTempDir("llamactl-install-bin-");
  const home = makeTempDir("llamactl-install-home-");
  const installDir = join(home, "inst");
  const cgroupDir = join(cgroupRoot, "user.slice", "x", UNIT_NAME);
  mkdirSync(cgroupDir, { recursive: true });
  writeFileSync(join(cgroupDir, "cgroup.procs"), "4242\n");
  writeShims(fakeBin);

  const systemctlLogPath = join(cgroupRoot, "systemctl.log");
  const curlLogPath = join(cgroupRoot, "curl.log");
  const script = renderMixedInstallScript(cgroupRoot);
  const proc = Bun.spawnSync(["sh", "-c", script], {
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      HOME: home,
      LLAMACTL_INSTALL_DIR: installDir,
      LLAMACTL_AGENT_HOST: "127.0.0.1",
      FAKE_SYSTEMCTL_LOG: systemctlLogPath,
      FAKE_CURL_LOG: curlLogPath,
      FAKE_CGROUP_ROOT: cgroupRoot,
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
});
