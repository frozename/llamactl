/**
 * Service-file templates for the Sprint I-α install flow. The install
 * script writes one of these to the target host so the agent
 * launches on boot (+ restarts on crash) without the operator
 * hand-editing plists / units.
 *
 * Scope:
 *   * macOS: ~/Library/LaunchAgents/com.llamactl.agent.plist.
 *     `launchctl load` wires it in; `KeepAlive` restarts on exit.
 *   * Linux: ~/.config/systemd/user/llamactl-agent.service.
 *     `systemctl --user enable --now` wires it in; `Restart=always`
 *     handles crashes. Requires `loginctl enable-linger <user>` for
 *     headless hosts that want the service alive without a logged-in
 *     session — documented in the script output.
 *
 * Both forms pin stderr to a predictable log file so troubleshooting
 * works without `journalctl --user` expertise.
 *
 * Root-level installs (/Library/LaunchDaemons, /etc/systemd/system)
 * are deferred to --system mode in a later slice.
 */

function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export interface ServiceTemplateOptions {
  /** Absolute path to the llamactl-agent binary. */
  binaryPath: string;
  /** Absolute path to the agent's state dir (~/.llamactl-style). */
  agentDir: string;
  /** Absolute path to a writable log dir. */
  logDir: string;
  /** systemd KillMode. #806 phase 4: mixed is safe only while every engine
   *  runs in its own systemd scope. Defaults to process. */
  killMode?: "process" | "mixed";
}

export const LAUNCHD_LABEL = "com.llamactl.agent";
export const LAUNCHD_PLIST_PATH_DEFAULT = "~/Library/LaunchAgents/com.llamactl.agent.plist";
export const SYSTEMD_UNIT_PATH_DEFAULT = "~/.config/systemd/user/llamactl-agent.service";
const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup";

// The union is erased at runtime, so an out-of-band value from a JS caller
// still reaches here. Validate rather than emit a directive systemd rejects at
// daemon-reload.
function resolveKillMode(killMode: "process" | "mixed" | undefined): "process" | "mixed" {
  const value: string = killMode ?? "process";
  if (value === "process" || value === "mixed") return value;
  throw new Error("generateSystemdUnit: killMode must be process or mixed");
}

/**
 * macOS LaunchAgent plist. The user-scoped install (`~/Library/
 * LaunchAgents`) runs on login; headless Macs running agents 24/7
 * should run this as the primary user with auto-login enabled OR
 * switch to a LaunchDaemon (--system in a later slice).
 */
export function generateLaunchdPlist(opts: ServiceTemplateOptions): string {
  const binaryPath = xmlEscape(opts.binaryPath);
  const agentDir = xmlEscape(opts.agentDir);
  const logDir = xmlEscape(opts.logDir);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LAUNCHD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${binaryPath}</string>
      <string>agent</string>
      <string>serve</string>
      <string>--dir=${agentDir}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${logDir}/llamactl-agent.log</string>
    <key>StandardErrorPath</key>
    <string>${logDir}/llamactl-agent.err</string>
    <key>EnvironmentVariables</key>
    <dict>
      <key>LLAMACTL_AGENT_DIR</key>
      <string>${agentDir}</string>
    </dict>
</dict>
</plist>
`;
}

/**
 * Linux systemd user unit. Requires `loginctl enable-linger <user>`
 * on headless hosts so the unit survives logout (and runs at boot).
 * Prints that hint alongside the write.
 *
 * #196: OOMScoreAdjust=100 is the lowest value an unprivileged user unit
 * can set under a user manager running at 100 (user units inherit 200).
 *
 * #806 phase 4: KillMode stays process unless the caller opts into mixed;
 * mixed only ever leaves the agent's own main process alive, so the guard in
 * renderSystemdKillModeGuard has to clear the cgroup first.
 */
export function generateSystemdUnit(opts: ServiceTemplateOptions): string {
  return `[Unit]
Description=llamactl agent
Documentation=https://github.com/frozename/llamactl
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${opts.binaryPath} agent serve --dir=${opts.agentDir}
Restart=always
KillMode=${resolveKillMode(opts.killMode)}
OOMScoreAdjust=100
RestartSec=3
Environment=LLAMACTL_AGENT_DIR=${opts.agentDir}
StandardOutput=append:${opts.logDir}/llamactl-agent.log
StandardError=append:${opts.logDir}/llamactl-agent.err

[Install]
WantedBy=default.target
`;
}

// Both the unit name and the cgroup root land inside single-quoted shell
// strings. Reject the two characters that would break out of one rather than
// emitting shell that re-routes the install.
function rejectShellBreakout(value: string, label: string): string {
  if (value.includes("'")) {
    throw new Error(`renderSystemdKillModeGuard: ${label} may not contain single quotes`);
  }
  if (/[\n\r]/.test(value)) {
    throw new Error(`renderSystemdKillModeGuard: ${label} may not contain newlines`);
  }
  return value;
}

/**
 * #806 phase 4: POSIX sh fragment mirroring `agent install-systemd`
 * --kill-mode=mixed's cgroup guard, for hosts wired up by the install script
 * instead of the CLI. Kills every process in the unit's cgroup, so it refuses
 * the install while anything other than the agent (typically an engine spawned
 * before engines moved into their own scopes) still sits in it.
 *
 * Safe under `set -eu`: every variable is assigned before use and every
 * command that can fail is guarded. Exits 1 on a refusal, otherwise falls
 * through.
 */
export function renderSystemdKillModeGuard(opts: {
  unitName: string;
  cgroupRoot?: string;
}): string {
  const unitName = rejectShellBreakout(opts.unitName, "unitName");
  const cgroupRoot = rejectShellBreakout(opts.cgroupRoot ?? DEFAULT_CGROUP_ROOT, "cgroupRoot");
  return `# #806 phase 4: KillMode=mixed kills every process in the unit's cgroup.
# Refuse the install while anything other than the agent runs in there.
LLAMACTL_KM_UNIT='${unitName}'
LLAMACTL_KM_CGROUP_ROOT='${cgroupRoot}'
if command -v systemctl >/dev/null 2>&1; then
  LLAMACTL_KM_SHOW=$(systemctl --user show -p LoadState -p ActiveState -p MainPID -p ControlGroup "$LLAMACTL_KM_UNIT" 2>/dev/null) || LLAMACTL_KM_SHOW=""
  LLAMACTL_KM_LOAD=$(printf '%s\\n' "$LLAMACTL_KM_SHOW" | sed -n 's/^LoadState=//p')
  LLAMACTL_KM_MAIN=$(printf '%s\\n' "$LLAMACTL_KM_SHOW" | sed -n 's/^MainPID=//p')
  LLAMACTL_KM_CG=$(printf '%s\\n' "$LLAMACTL_KM_SHOW" | sed -n 's/^ControlGroup=//p')
  case "$LLAMACTL_KM_MAIN" in
    ''|*[!0-9]*) LLAMACTL_KM_MAIN=0 ;;
  esac
  if [ "$LLAMACTL_KM_LOAD" = "loaded" ] && [ -n "$LLAMACTL_KM_CG" ]; then
    if ! LLAMACTL_KM_PROCS=$(cat "$LLAMACTL_KM_CGROUP_ROOT$LLAMACTL_KM_CG/cgroup.procs" 2>/dev/null); then
      echo "llamactl install-agent: refusing KillMode=mixed: cannot read $LLAMACTL_KM_UNIT's cgroup.procs ($LLAMACTL_KM_CG); reinstall with killMode=process" >&2
      exit 1
    fi
    LLAMACTL_KM_OTHERS=""
    LLAMACTL_KM_COUNT=0
    for LLAMACTL_KM_PID in $LLAMACTL_KM_PROCS; do
      case "$LLAMACTL_KM_PID" in
        ''|0) continue ;;
      esac
      if [ "$LLAMACTL_KM_MAIN" -gt 0 ] && [ "$LLAMACTL_KM_PID" = "$LLAMACTL_KM_MAIN" ]; then
        continue
      fi
      LLAMACTL_KM_COUNT=$((LLAMACTL_KM_COUNT + 1))
      if [ -z "$LLAMACTL_KM_OTHERS" ]; then
        LLAMACTL_KM_OTHERS="$LLAMACTL_KM_PID"
      else
        LLAMACTL_KM_OTHERS="$LLAMACTL_KM_OTHERS, $LLAMACTL_KM_PID"
      fi
    done
    if [ "$LLAMACTL_KM_COUNT" -gt 0 ]; then
      echo "llamactl install-agent: refusing KillMode=mixed: $LLAMACTL_KM_UNIT has $LLAMACTL_KM_COUNT other process(es) in its cgroup (pid $LLAMACTL_KM_OTHERS): the restart would kill them; reinstall with killMode=process until no engine runs in the agent cgroup" >&2
      exit 1
    fi
  fi
fi`;
}
