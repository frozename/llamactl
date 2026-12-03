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
import {
  generateLaunchdPlist,
  generateSystemdUnit,
  LAUNCHD_LABEL,
} from "../src/server/service-templates.js";

/**
 * Shape + content assertions for the service templates. The install
 * script writes these verbatim (after __BIN__ / __DIR__ / __LOG__
 * substitution); end-to-end validation — does launchctl / systemctl
 * actually accept them — lives in a manual smoke test on a real
 * host, not in unit tests.
 */

const OPTS = {
  binaryPath: "/home/me/.llamactl/bin/llamactl-agent",
  agentDir: "/home/me/.llamactl",
  logDir: "/home/me/.llamactl/logs",
};

describe("generateLaunchdPlist", () => {
  test("emits a valid plist structure with the llamactl label + KeepAlive + RunAtLoad", () => {
    const plist = generateLaunchdPlist(OPTS);
    expect(plist.startsWith('<?xml version="1.0"')).toBe(true);
    expect(plist).toContain("<!DOCTYPE plist PUBLIC");
    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    // ProgramArguments invoke the binary with the right argv.
    expect(plist).toContain("<string>/home/me/.llamactl/bin/llamactl-agent</string>");
    expect(plist).toContain("<string>agent</string>");
    expect(plist).toContain("<string>serve</string>");
    expect(plist).toContain("<string>--dir=/home/me/.llamactl</string>");
    // Crash + boot handling.
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("<key>KeepAlive</key>");
    // Log paths go where the env var says.
    expect(plist).toContain("/home/me/.llamactl/logs/llamactl-agent.log");
    expect(plist).toContain("/home/me/.llamactl/logs/llamactl-agent.err");
    // Env var for the agent dir is threaded through.
    expect(plist).toContain("<key>LLAMACTL_AGENT_DIR</key>");
    expect(plist).toContain("<string>/home/me/.llamactl</string>");
  });

  test("XML-escapes metacharacters in paths", () => {
    const plist = generateLaunchdPlist({
      binaryPath: "/weird/<path>&more/llamactl-agent",
      agentDir: "/weird/<path>&more",
      logDir: "/weird/<path>&more/logs",
    });
    // Raw < > & never appear inside <string> values; they're escaped.
    expect(plist).not.toContain("/weird/<path>&more");
    expect(plist).toContain("/weird/&lt;path&gt;&amp;more");
  });
});

describe("generateSystemdUnit", () => {
  test("emits a valid [Unit]/[Service]/[Install] file with restart-always", () => {
    const unit = generateSystemdUnit(OPTS);
    expect(unit).toContain("[Unit]");
    expect(unit).toContain("Description=llamactl agent");
    expect(unit).toContain("After=network-online.target");
    expect(unit).toContain("[Service]");
    expect(unit).toContain("Type=simple");
    expect(unit).toContain(
      "ExecStart=/home/me/.llamactl/bin/llamactl-agent agent serve --dir=/home/me/.llamactl",
    );
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("KillMode=process");
    expect(unit).toContain("Environment=LLAMACTL_AGENT_DIR=/home/me/.llamactl");
    expect(unit).toContain("StandardOutput=append:/home/me/.llamactl/logs/llamactl-agent.log");
    expect(unit).toContain("StandardError=append:/home/me/.llamactl/logs/llamactl-agent.err");
    expect(unit).toContain("[Install]");
    expect(unit).toContain("WantedBy=default.target");
  });

  test("sets OOMScoreAdjust=100 right after KillMode=process (#196)", () => {
    const unit = generateSystemdUnit(OPTS);
    expect(unit).toContain("\nKillMode=process\nOOMScoreAdjust=100\nRestartSec=3\n");
    const oomLines = unit.split("\n").filter((line) => line.startsWith("OOMScoreAdjust="));
    expect(oomLines).toEqual(["OOMScoreAdjust=100"]);
  });

  test("accepts KillMode=mixed and keeps OOMScoreAdjust + RestartSec ordering", () => {
    const opts = { ...OPTS, killMode: "mixed" as const };
    const unit = generateSystemdUnit(opts);
    expect(unit).toContain("\nKillMode=mixed\nOOMScoreAdjust=100\nRestartSec=3\n");
    expect(unit).not.toContain("KillMode=process");
  });

  test("explicit KillMode=process renders byte-identically to the default", () => {
    const opts = { ...OPTS, killMode: "process" as const };
    expect(generateSystemdUnit(opts)).toBe(generateSystemdUnit(OPTS));
  });

  test("rejects an unknown killMode runtime value", () => {
    const opts = { ...OPTS, killMode: "control-group" as never };
    expect(() => generateSystemdUnit(opts)).toThrow(/killMode/);
  });
});

const UNIT_NAME = "llamactl-agent.service";
const CONTROL_GROUP = `/user.slice/x/${UNIT_NAME}`;
const LOADED_SHOW = [
  "LoadState=loaded",
  "ActiveState=active",
  "MainPID=4242",
  `ControlGroup=${CONTROL_GROUP}`,
].join("\n");

const guardTempDirs: string[] = [];

afterEach(() => {
  for (const dir of guardTempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface KillModeGuardRun {
  fakeShow: string;
  fakeShowCode: string;
  controlGroup: string;
  procs: string | null;
}

function runKillModeGuard(opts: KillModeGuardRun): {
  exitCode: number;
  stdout: string;
  stderr: string;
  argsLog: string;
} {
  const cgroupRoot = mkdtempSync(join(tmpdir(), "llamactl-killmode-cgroup-"));
  const fakeBin = mkdtempSync(join(tmpdir(), "llamactl-killmode-bin-"));
  guardTempDirs.push(cgroupRoot, fakeBin);
  const argsLog = join(cgroupRoot, "systemctl-args.log");
  const systemctlPath = join(fakeBin, "systemctl");
  writeFileSync(
    systemctlPath,
    '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$FAKE_ARGS_LOG"\nprintf \'%s\\n\' "$FAKE_SHOW"\nexit "${FAKE_SHOW_CODE:-0}"\n',
  );
  chmodSync(systemctlPath, 0o755);

  if (opts.controlGroup !== "") {
    const cgroupDir = join(cgroupRoot, ...opts.controlGroup.split("/").filter(Boolean));
    mkdirSync(cgroupDir, { recursive: true });
    if (opts.procs !== null) {
      writeFileSync(join(cgroupDir, "cgroup.procs"), opts.procs);
    }
  }

  const guard = templates.renderSystemdKillModeGuard({ unitName: UNIT_NAME, cgroupRoot });
  const proc = Bun.spawnSync(["sh", "-c", "set -eu\n" + guard + "\necho GUARD_PASSED"], {
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      FAKE_SHOW: opts.fakeShow,
      FAKE_SHOW_CODE: opts.fakeShowCode,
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

describe("renderSystemdKillModeGuard", () => {
  test("passes when the only cgroup process is the systemd main pid", () => {
    expect(typeof templates.renderSystemdKillModeGuard).toBe("function");
    const result = runKillModeGuard({
      fakeShow: LOADED_SHOW,
      fakeShowCode: "0",
      controlGroup: CONTROL_GROUP,
      procs: "4242\n",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("GUARD_PASSED");
    expect(result.argsLog).toContain("--user show");
    expect(result.argsLog).toContain("-p LoadState");
    expect(result.argsLog).toContain("-p MainPID");
    expect(result.argsLog).toContain("-p ControlGroup");
    expect(result.argsLog).toContain(UNIT_NAME);
  });

  test("refuses when the unit cgroup contains an extra process", () => {
    expect(typeof templates.renderSystemdKillModeGuard).toBe("function");
    const result = runKillModeGuard({
      fakeShow: LOADED_SHOW,
      fakeShowCode: "0",
      controlGroup: CONTROL_GROUP,
      procs: "4242\n5151\n",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("GUARD_PASSED");
    expect(result.stderr).toContain("KillMode=mixed");
    expect(result.stderr).toContain("pid 5151");
  });

  test("refuses foreign cgroup processes when the unit is inactive", () => {
    expect(typeof templates.renderSystemdKillModeGuard).toBe("function");
    const result = runKillModeGuard({
      fakeShow: [
        "LoadState=loaded",
        "ActiveState=inactive",
        "MainPID=0",
        `ControlGroup=${CONTROL_GROUP}`,
      ].join("\n"),
      fakeShowCode: "0",
      controlGroup: CONTROL_GROUP,
      procs: "5151\n",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("GUARD_PASSED");
    expect(result.stderr).toContain("pid 5151");
  });

  test("refuses when cgroup.procs cannot be read", () => {
    expect(typeof templates.renderSystemdKillModeGuard).toBe("function");
    const result = runKillModeGuard({
      fakeShow: LOADED_SHOW,
      fakeShowCode: "0",
      controlGroup: CONTROL_GROUP,
      procs: null,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("GUARD_PASSED");
    expect(result.stderr).toContain("cannot read");
  });

  test("passes when the unit is not loaded", () => {
    expect(typeof templates.renderSystemdKillModeGuard).toBe("function");
    const result = runKillModeGuard({
      fakeShow: [
        "LoadState=not-found",
        "ActiveState=inactive",
        "MainPID=0",
        `ControlGroup=${CONTROL_GROUP}`,
      ].join("\n"),
      fakeShowCode: "0",
      controlGroup: CONTROL_GROUP,
      procs: "5151\n",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("GUARD_PASSED");
  });

  test("passes when systemctl show fails", () => {
    expect(typeof templates.renderSystemdKillModeGuard).toBe("function");
    const result = runKillModeGuard({
      fakeShow: LOADED_SHOW,
      fakeShowCode: "1",
      controlGroup: CONTROL_GROUP,
      procs: "4242\n5151\n",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("GUARD_PASSED");
  });

  test("passes when systemd reports an empty control group", () => {
    expect(typeof templates.renderSystemdKillModeGuard).toBe("function");
    const result = runKillModeGuard({
      fakeShow: ["LoadState=loaded", "ActiveState=active", "MainPID=4242", "ControlGroup="].join(
        "\n",
      ),
      fakeShowCode: "0",
      controlGroup: "",
      procs: null,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("GUARD_PASSED");
  });

  test("rejects a single quote or a newline in unitName", () => {
    for (const unitName of [
      "llamactl'agent.service",
      "llamactl\nagent.service",
      "llamactl\ragent.service",
    ]) {
      expect(() => templates.renderSystemdKillModeGuard({ unitName })).toThrow(/unitName/);
    }
  });

  test("rejects a single quote or a newline in cgroupRoot", () => {
    for (const cgroupRoot of ["/sys/fs/'cgroup", "/sys/fs/cgroup\n", "/sys/fs/cgroup\r"]) {
      expect(() =>
        templates.renderSystemdKillModeGuard({ unitName: UNIT_NAME, cgroupRoot }),
      ).toThrow(/cgroupRoot/);
    }
  });
});
