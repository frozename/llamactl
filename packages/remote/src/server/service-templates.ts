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

const COULD_NOT_RE_READ_MESSAGE =
  "llamactl install-agent: refusing KillMode=mixed: could not re-read $LLAMACTL_KM_UNIT from systemd " +
  "(it was loaded at the first check), so its cgroup guard cannot be confirmed; reinstall with killMode=process";

// The hand-off flag the first check leaves for the re-check, both rendered into
// the same shell. It is deliberately unprefixed: nothing outside the script
// reads it, and every LLAMACTL-prefixed token in src has to be enumerated by the
// install-script env inventory.
const SEEN_FLAG = "KM_SEEN";

/** Fail-closed re-check branch, at the two indents the re-check needs (inside
 *  the systemctl probe and where a missing systemctl falls out to). */
function couldNotReReadBranch(head: string, pad: string): string {
  return `${head} [ "\${${SEEN_FLAG}:-0}" = 1 ]; then
${pad}echo "${COULD_NOT_RE_READ_MESSAGE}" >&2
${pad}exit 1
`;
}

const ENV_FILE_SCOPE_AWK = String.raw`BEGIN {
  PREKEY = 0
  KEYSTATE = 1
  PREVALUE = 2
  VALUESTATE = 3
  VALUEESCAPE = 4
  SINGLEQUOTE = 5
  DOUBLEQUOTE = 6
  DOUBLEQUOTEESCAPE = 7
  COMMENTSTATE = 8
  state = PREKEY
  key = ""
  value = ""
  lastwhite = -1
  scope = ""
  scopeset = 0
}

function envnewline(c) {
  return c == "\n" || c == "\r"
}

function envws(c) {
  return c == " " || c == "\t" || envnewline(c)
}

function envtrimkey(k,    start, end) {
  start = 1
  while (start <= length(k) && envws(substr(k, start, 1))) start++
  end = length(k)
  while (end >= start && envws(substr(k, end, 1))) end--
  if (end < start) return ""
  return substr(k, start, end - start + 1)
}

function envstripexport(k,    rest, pos) {
  if (substr(k, 1, 6) != "export" || length(k) <= 6 || !envws(substr(k, 7, 1))) return k
  rest = substr(k, 8)
  pos = 1
  while (pos <= length(rest) && envws(substr(rest, pos, 1))) pos++
  return substr(rest, pos)
}

function envappendunquoted(c) {
  if (!envws(c)) {
    lastwhite = -1
  } else if (lastwhite < 0) {
    lastwhite = length(value)
  }
  value = value c
}

function envpush(strip,    k) {
  k = envstripexport(envtrimkey(key))
  if (strip && lastwhite >= 0) value = substr(value, 1, lastwhite)
  if (k == "LLAMACTL_ENGINE_SCOPE") {
    scope = value
    scopeset = 1
  }
  key = ""
  value = ""
  lastwhite = -1
}

function envvaluestate() {
  return state == PREVALUE || state == VALUESTATE || state == VALUEESCAPE || state == SINGLEQUOTE || state == DOUBLEQUOTE || state == DOUBLEQUOTEESCAPE
}

function envconsume(c) {
  if (state == PREKEY) {
    if (c == "#" || c == ";") {
      state = COMMENTSTATE
    } else if (!envws(c)) {
      state = KEYSTATE
      key = c
    }
  } else if (state == KEYSTATE) {
    if (envnewline(c)) {
      state = PREKEY
      key = ""
    } else if (c == "=") {
      state = PREVALUE
      value = ""
      lastwhite = -1
    } else {
      key = key c
    }
  } else if (state == PREVALUE) {
    if (envnewline(c)) {
      state = PREKEY
      envpush(0)
    } else if (c == "\047") {
      state = SINGLEQUOTE
    } else if (c == "\"") {
      state = DOUBLEQUOTE
    } else if (c == "\\") {
      state = VALUEESCAPE
    } else if (!envws(c)) {
      state = VALUESTATE
      envappendunquoted(c)
    }
  } else if (state == VALUESTATE) {
    if (envnewline(c)) {
      state = PREKEY
      envpush(1)
    } else if (c == "\\") {
      state = VALUEESCAPE
      lastwhite = -1
    } else {
      envappendunquoted(c)
    }
  } else if (state == VALUEESCAPE) {
    state = VALUESTATE
    if (!envnewline(c)) value = value c
  } else if (state == SINGLEQUOTE) {
    if (c == "\047") {
      state = PREVALUE
    } else {
      value = value c
    }
  } else if (state == DOUBLEQUOTE) {
    if (c == "\"") {
      state = PREVALUE
    } else if (c == "\\") {
      state = DOUBLEQUOTEESCAPE
    } else {
      value = value c
    }
  } else if (state == DOUBLEQUOTEESCAPE) {
    state = DOUBLEQUOTE
    if (c == "\"" || c == "\\" || c == "\140" || c == "$") {
      value = value c
    } else if (c != "\n") {
      value = value "\\" c
    }
  } else if (state == COMMENTSTATE) {
    if (envnewline(c)) state = PREKEY
  }
}

{
  if (NR > 1) envconsume("\n")
  for (i = 1; i <= length($0); i++) envconsume(substr($0, i, 1))
}

END {
  if (nl == 1) envconsume("\n")
  if (envvaluestate()) envpush(state == VALUESTATE)
  if (scopeset) {
    if (scope == "off") {
      print "off"
    } else if (scope == "require") {
      print "require"
    } else {
      print "set"
    }
  }
}
`;

/** One EnvironmentFile= setting inside the drop-in scan. The list-order
 *  semantics are streaming: a file that sets the scope replaces the previous
 *  file result, an empty assignment resets that result, and unreadable files
 *  are skipped. File contents are parsed with systemd's EnvironmentFile
 *  grammar, as parseEnvFile does. Supported systemd specifiers expand before
 *  the read; one that cannot be resolved refuses the install instead of
 *  skipping the file. */
function envFileScopeLines(): string[] {
  return [
    '          if [ "$KM_KEY" = "EnvironmentFile" ]; then',
    '            if [ -z "$KM_VAL" ]; then',
    '              KM_FSCOPE=""',
    "              KM_FSCOPE_SET=0",
    '              KM_FSCOPE_FILE=""',
    '              KM_FSCOPE_FROM=""',
    "              continue",
    "            fi",
    "            KM_FPATH=${KM_VAL#-}",
    "            KM_FRAW=$KM_FPATH",
    "            KM_FREST=$KM_FRAW",
    '            KM_FOUT=""',
    "            KM_FBAD=0",
    '            while [ "$KM_FBAD" = 0 ]; do',
    '              case "$KM_FREST" in',
    "                *%*) ;;",
    "                *) KM_FOUT=$KM_FOUT$KM_FREST; break ;;",
    "              esac",
    '              KM_FOUT=$KM_FOUT${KM_FREST%%"%"*}',
    '              KM_FREST=${KM_FREST#*"%"}',
    '              if [ -z "$KM_FREST" ]; then',
    "                KM_FBAD=1",
    "                break",
    "              fi",
    '              KM_FSPEC=${KM_FREST%"${KM_FREST#?}"}',
    "              KM_FREST=${KM_FREST#?}",
    '              case "$KM_FSPEC" in',
    "                %) KM_FOUT=$KM_FOUT% ;;",
    "                h)",
    '                  if [ -z "${HOME:-}" ]; then',
    "                    KM_FBAD=1",
    "                  else",
    "                    KM_FOUT=$KM_FOUT$HOME",
    "                  fi",
    "                  ;;",
    "                u)",
    "                  KM_FEXP=${USER:-}",
    '                  if [ -z "$KM_FEXP" ]; then',
    "                    KM_FEXP=$(id -un 2>/dev/null || true)",
    "                  fi",
    '                  if [ -z "$KM_FEXP" ]; then',
    "                    KM_FBAD=1",
    "                  else",
    "                    KM_FOUT=$KM_FOUT$KM_FEXP",
    "                  fi",
    "                  ;;",
    "                U)",
    "                  KM_FEXP=$(id -u 2>/dev/null || true)",
    '                  case "$KM_FEXP" in',
    '                    ""|*[!0-9]*) KM_FBAD=1 ;;',
    "                    *) KM_FOUT=$KM_FOUT$KM_FEXP ;;",
    "                  esac",
    "                  ;;",
    "                t)",
    '                  if [ -z "${XDG_RUNTIME_DIR:-}" ]; then',
    "                    KM_FBAD=1",
    "                  else",
    "                    KM_FOUT=$KM_FOUT$XDG_RUNTIME_DIR",
    "                  fi",
    "                  ;;",
    "                i|I) ;;",
    "                *) KM_FBAD=1 ;;",
    "              esac",
    "            done",
    '            if [ "$KM_FBAD" != 0 ]; then',
    '              echo "llamactl install-agent: refusing KillMode=mixed: cannot resolve the systemd specifiers in EnvironmentFile $KM_FRAW from drop-in $KM_DROPIN, so its LLAMACTL_ENGINE_SCOPE cannot be checked; reinstall with killMode=process" >&2',
    "              exit 1",
    "            fi",
    "            KM_FPATH=$KM_FOUT",
    '            if [ -r "$KM_FPATH" ] && cat "$KM_FPATH" >/dev/null 2>&1; then',
    '              KM_FLAST=$(tail -c 1 "$KM_FPATH")',
    '              if [ -z "$KM_FLAST" ]; then',
    "                KM_FNL=1",
    "              else",
    "                KM_FNL=0",
    "              fi",
    `              if ! KM_FRES=$(awk -v nl="$KM_FNL" '${ENV_FILE_SCOPE_AWK}' "$KM_FPATH"); then`,
    '                echo "llamactl install-agent: refusing KillMode=mixed: cannot parse EnvironmentFile $KM_FPATH from drop-in $KM_DROPIN, so its LLAMACTL_ENGINE_SCOPE cannot be checked; reinstall with killMode=process" >&2',
    "                exit 1",
    "              fi",
    '              case "$KM_FRES" in',
    "                off)",
    "                  KM_FSCOPE=off",
    "                  KM_FSCOPE_SET=1",
    "                  KM_FSCOPE_FILE=$KM_FPATH",
    "                  KM_FSCOPE_FROM=$KM_DROPIN",
    "                  ;;",
    "                require)",
    "                  KM_FSCOPE=require",
    "                  KM_FSCOPE_SET=1",
    "                  KM_FSCOPE_FILE=$KM_FPATH",
    "                  KM_FSCOPE_FROM=$KM_DROPIN",
    "                  ;;",
    "                set)",
    "                  KM_FSCOPE=set",
    "                  KM_FSCOPE_SET=1",
    "                  KM_FSCOPE_FILE=$KM_FPATH",
    "                  KM_FSCOPE_FROM=$KM_DROPIN",
    "                  ;;",
    "              esac",
    "            fi",
    "            continue",
    "          fi",
  ];
}

/** EnvironmentFile= applies after Environment=, so its refusal wins over the
 *  drop-in Environment= result whenever a file assigned the scope key. */
function envFileScopeRefusalLines(): string[] {
  return [
    '    if [ "$KM_FSCOPE_SET" = 1 ] && [ "$KM_FSCOPE" = "off" ]; then',
    '      echo "llamactl install-agent: refusing KillMode=mixed: LLAMACTL_ENGINE_SCOPE=off (set by EnvironmentFile $KM_FSCOPE_FILE from drop-in $KM_FSCOPE_FROM) makes engines fall back to a direct spawn inside the agent cgroup, and the unit\'s stop would kill them; reinstall with killMode=process" >&2',
    "      exit 1",
    "    fi",
  ];
}

/** First-check-only systemd user manager environment read (#806). The read is
 *  gated on KM_SHOW_OK — a deliberate divergence from `agent install-systemd`,
 *  which reads the manager environment unconditionally — so a host whose
 *  systemctl cannot show the unit keeps the first check's pass-through. The
 *  parse loop reads a here-doc instead of a pipe so it runs in this shell and
 *  its KM_MSCOPE assignments survive; the unquoted delimiter expands
 *  $KM_MENV without re-expanding the value. The last scope line wins, the way
 *  the manager environment resolves duplicate keys. */
function managerEnvCheckBlock(): string[] {
  return [
    '  KM_MENV=""',
    '  KM_MLINE=""',
    '  KM_MSCOPE=""',
    "  KM_MSCOPE_SET=0",
    '  if [ "$KM_SHOW_OK" = 1 ]; then',
    "    KM_MENV=$(systemctl --user show-environment 2>/dev/null) || {",
    '      echo "llamactl install-agent: refusing KillMode=mixed: cannot read the systemd user manager environment (systemctl --user show-environment failed), so its LLAMACTL_ENGINE_SCOPE cannot be checked; reinstall with killMode=process" >&2',
    "      exit 1",
    "    }",
    "    while IFS= read -r KM_MLINE; do",
    '      case "$KM_MLINE" in',
    "        LLAMACTL_ENGINE_SCOPE=*) KM_MSCOPE=${KM_MLINE#LLAMACTL_ENGINE_SCOPE=}; KM_MSCOPE_SET=1 ;;",
    "      esac",
    "    done <<KM_MENV_EOF",
    "$KM_MENV",
    "KM_MENV_EOF",
    "  fi",
  ];
}

/** Refusal for a systemd user manager environment that disables engine scopes
 *  (#806). Only fires when neither a drop-in Environment=/EnvironmentFile=
 *  result nor an Environment= reset left a scope answer, so drop-in settings
 *  override the manager environment the way systemd applies them. Sits outside
 *  the drop-in block's loaded check so a fresh install is covered too. */
function managerOffRefusalBlock(): string[] {
  return [
    '  if [ "$KM_SHOW_OK" = 1 ]; then',
    '    if [ "$KM_FSCOPE_SET" != 1 ] && [ "$KM_SCOPE_SET" != 1 ] && [ "$KM_MSCOPE_SET" = 1 ] && [ "$KM_MSCOPE" = "off" ]; then',
    '      echo "llamactl install-agent: refusing KillMode=mixed: LLAMACTL_ENGINE_SCOPE=off (set in the systemd user manager environment; see systemctl --user show-environment) makes engines fall back to a direct spawn inside the agent cgroup, and the unit\'s stop would kill them; clear it with systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE or reinstall with killMode=process" >&2',
    "      exit 1",
    "    fi",
    "  fi",
  ];
}

/** Warns, without refusing, when KillMode=mixed leaves the engine scope
 *  optional (#806), mirroring the install-systemd warning #1501 adds to
 *  `llamactl update`: with the scope unset or set to anything but exactly
 *  `require` (no trim, no case folding), an engine whose systemd scope cannot
 *  be set up falls back to a direct spawn inside the agent cgroup, where the
 *  unit's next stop, restart or crash kills it. Resolution follows systemd's
 *  precedence: EnvironmentFile= beats Environment=, drop-ins beat the user
 *  manager environment. Never exits — the install goes ahead and the operator
 *  sees the warning on stderr. printf, not echo, so a path or value carried
 *  in the state text is not escape-interpreted. */
function scopeRequireWarningBlock(): string[] {
  return [
    '  KM_RSCOPE=""',
    "  KM_RSCOPE_SET=0",
    '  KM_RSCOPE_STATE=""',
    '  if [ "$KM_SHOW_OK" != 1 ]; then',
    '    KM_RSCOPE_STATE="unchecked (systemctl --user show failed)"',
    '  elif [ "$KM_FSCOPE_SET" = 1 ]; then',
    "    KM_RSCOPE=$KM_FSCOPE",
    "    KM_RSCOPE_SET=1",
    '    KM_RSCOPE_STATE="not set to require (set by EnvironmentFile $KM_FSCOPE_FILE from drop-in $KM_FSCOPE_FROM)"',
    '  elif [ "$KM_SCOPE_SET" = 1 ]; then',
    "    KM_RSCOPE=$KM_SCOPE",
    "    KM_RSCOPE_SET=1",
    '    KM_RSCOPE_STATE="not set to require (set by drop-in $KM_SCOPE_FROM)"',
    '  elif [ "$KM_MSCOPE_SET" = 1 ]; then',
    "    KM_RSCOPE=$KM_MSCOPE",
    "    KM_RSCOPE_SET=1",
    '    KM_RSCOPE_STATE="not set to require (set in the systemd user manager environment)"',
    "  else",
    '    KM_RSCOPE_STATE="unset"',
    "  fi",
    '  if [ "$KM_SHOW_OK" = 1 ] && [ "$KM_RSCOPE_SET" = 1 ] && [ "$KM_RSCOPE" = "require" ]; then',
    "    :",
    "  else",
    "    printf '%s\\n' \"llamactl install-agent: warning: KillMode=mixed with LLAMACTL_ENGINE_SCOPE $KM_RSCOPE_STATE lets an engine whose systemd scope cannot be set up fall back to a direct spawn inside the agent cgroup, where the unit's next stop, restart or crash kills it; set LLAMACTL_ENGINE_SCOPE=require in a unit drop-in or with systemctl --user set-environment to refuse such a launch instead\" >&2",
    "  fi",
  ];
}

/** First-check drop-in Environment= and EnvironmentFile= scan. The shell is
 *  deliberately the fail-closed subset of install-systemd's parser: quotes are
 *  stripped only when they surround a whole whitespace-separated token, a scope
 *  token that still carries a quote (part of a quoted multi-assignment) counts
 *  as off, and EnvironmentFile= entries apply in list order after every
 *  Environment= setting. Their supported specifiers expand before the file
 *  read, and one outside that set refuses the install. Drop-in lines are
 *  joined across odd-backslash continuations, and comments are dropped first,
 *  the way systemd reads them. KM_SCOPE_SET records whether any drop-in
 *  assigned the scope key, so the manager-environment refusal can tell a
 *  drop-in override from silence. */
function dropInScopeBlock(): string {
  return [
    '  KM_DROPINS=""',
    '  KM_DROPIN=""',
    '  KM_SCOPE=""',
    '  KM_SCOPE_FROM=""',
    "  KM_SCOPE_SET=0",
    "  KM_IN_SVC=0",
    '  KM_LINE=""',
    '  KM_KEY=""',
    '  KM_VAL=""',
    '  KM_TOK=""',
    '  KM_FSCOPE=""',
    "  KM_FSCOPE_SET=0",
    '  KM_FSCOPE_FILE=""',
    '  KM_FSCOPE_FROM=""',
    '  KM_FPATH=""',
    '  KM_FRAW=""; KM_FREST=""; KM_FOUT=""',
    '  KM_FSPEC=""; KM_FEXP=""; KM_FBAD=""',
    '  KM_FRES=""',
    '  KM_FNL=""',
    '  KM_FLAST=""',
    '  KM_RAW=""',
    '  KM_PEND=""',
    "  KM_EOF=0",
    "  KM_CR=$(printf '\\r')",
    '  KM_TAIL=""',
    '  if [ "$LLAMACTL_KM_LOAD" = "loaded" ]; then',
    "    KM_DROPINS=$(printf '%s\\n' \"$LLAMACTL_KM_SHOW\" | sed -n 's/^DropInPaths=//p')",
    '    if [ -n "$KM_DROPINS" ]; then',
    "      set -f",
    "      for KM_DROPIN in $KM_DROPINS; do",
    '        if [ ! -r "$KM_DROPIN" ] || ! cat "$KM_DROPIN" >/dev/null 2>&1; then',
    '          echo "llamactl install-agent: refusing KillMode=mixed: cannot read drop-in $KM_DROPIN listed by systemd; reinstall with killMode=process" >&2',
    "          exit 1",
    "        fi",
    "        KM_IN_SVC=0",
    '        KM_PEND=""; KM_EOF=0',
    '        while IFS= read -r KM_RAW || { KM_EOF=1; [ -n "$KM_RAW" ] || [ -n "$KM_PEND" ]; }; do',
    '          KM_RAW=${KM_RAW%"$KM_CR"}',
    "          case \"$(printf '%s\\n' \"$KM_RAW\" | sed 's/^[[:space:]]*//')\" in \\#*|\\;*) continue ;; esac",
    "          KM_TAIL=$KM_RAW",
    '          while :; do case "$KM_TAIL" in *\\\\\\\\) KM_TAIL=${KM_TAIL%\\\\\\\\} ;; *) break ;; esac; done',
    // A final unterminated line still loses its continuation backslash, the way
    // systemd reads it; at end of file the pending text is joined right away.
    '          case "$KM_TAIL" in *\\\\) KM_RAW=${KM_RAW%\\\\}; KM_PEND="$KM_PEND$KM_RAW "; KM_RAW=""; [ "$KM_EOF" = 1 ] || continue ;; esac',
    '          KM_LINE=$KM_PEND$KM_RAW; KM_PEND=""',
    "          KM_LINE=$(printf '%s\\n' \"$KM_LINE\" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')",
    '          case "$KM_LINE" in',
    '            ""|\\#*|\\;*) continue ;;',
    "          esac",
    '          case "$KM_LINE" in',
    "            \\[*\\])",
    '              if [ "$KM_LINE" = "[Service]" ]; then',
    "                KM_IN_SVC=1",
    "              else",
    "                KM_IN_SVC=0",
    "              fi",
    "              continue",
    "              ;;",
    "          esac",
    '          if [ "$KM_IN_SVC" != 1 ]; then',
    "            continue",
    "          fi",
    '          case "$KM_LINE" in',
    "            *=*) ;;",
    "            *) continue ;;",
    "          esac",
    "          KM_KEY=${KM_LINE%%=*}",
    "          KM_VAL=${KM_LINE#*=}",
    "          KM_KEY=$(printf '%s\\n' \"$KM_KEY\" | sed 's/[[:space:]]*$//')",
    "          KM_VAL=$(printf '%s\\n' \"$KM_VAL\" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')",
    ...envFileScopeLines(),
    '          if [ "$KM_KEY" != "Environment" ]; then',
    "            continue",
    "          fi",
    '          if [ -z "$KM_VAL" ]; then',
    '            KM_SCOPE=""',
    "            KM_SCOPE_SET=0",
    '            KM_SCOPE_FROM=""',
    "            continue",
    "          fi",
    "          for KM_TOK in $KM_VAL; do",
    '            case "$KM_TOK" in',
    '              \\"*\\")',
    '                KM_TOK=${KM_TOK#\\"}',
    '                KM_TOK=${KM_TOK%\\"}',
    "                ;;",
    "              \\'*\\')",
    "                KM_TOK=${KM_TOK#\\'}",
    "                KM_TOK=${KM_TOK%\\'}",
    "                ;;",
    "            esac",
    '            case "$KM_TOK" in',
    "              *=*)",
    "                KM_KEY=${KM_TOK%%=*}",
    '                KM_KEY=${KM_KEY#\\"}',
    "                KM_KEY=${KM_KEY#\\'}",
    '                if [ "$KM_KEY" = "LLAMACTL_ENGINE_SCOPE" ]; then',
    '                  case "$KM_TOK" in',
    "                    *\\\"*|*\\'*) KM_SCOPE=off ;;",
    "                    *) KM_SCOPE=${KM_TOK#*=} ;;",
    "                  esac",
    "                  KM_SCOPE_SET=1",
    '                  KM_SCOPE_FROM="$KM_DROPIN"',
    "                fi",
    "                ;;",
    "            esac",
    "          done",
    '        done < "$KM_DROPIN"',
    "      done",
    "      set +f",
    "    fi",
    '    if [ "$KM_FSCOPE_SET" != 1 ] && [ "$KM_SCOPE" = "off" ]; then',
    '      echo "llamactl install-agent: refusing KillMode=mixed: LLAMACTL_ENGINE_SCOPE=off (set by drop-in $KM_SCOPE_FROM) makes engines fall back to a direct spawn inside the agent cgroup, and the unit\'s stop would kill them; reinstall with killMode=process" >&2',
    "      exit 1",
    "    fi",
    ...envFileScopeRefusalLines(),
    "  fi",
    "",
  ].join("\n");
}

/**
 * #806 phase 4: POSIX sh fragment mirroring `agent install-systemd`
 * --kill-mode=mixed's cgroup guard, for hosts wired up by the install script
 * instead of the CLI. Kills every process in the unit's cgroup, so it refuses
 * the install while anything other than the agent (typically an engine spawned
 * before engines moved into their own scopes) still sits in it. The first
 * check reads systemd's drop-in list first and refuses when one is unreadable
 * or their ordered Environment= and EnvironmentFile= settings leave
 * LLAMACTL_ENGINE_SCOPE=off; the re-check stays cgroup-only. EnvironmentFile=
 * paths expand %h, %u, %U, %t and %% (with %i and %I empty because the agent
 * unit is not a template); any other or unresolvable specifier refuses the
 * install rather than failing open. Wildcards are still not expanded.
 *
 * The first check also reads the systemd user manager environment
 * (`systemctl --user show-environment`) and refuses when the read fails or the
 * manager sets LLAMACTL_ENGINE_SCOPE=off with nothing in the drop-ins
 * overriding it. That read runs only when the unit show succeeded, unlike
 * `agent install-systemd`, which reads the manager environment
 * unconditionally: a host whose systemctl cannot show the unit keeps the first
 * check's pass-through instead.
 *
 * The first check also warns, without refusing, when the unit's environment
 * leaves LLAMACTL_ENGINE_SCOPE anything other than exactly `require`: a
 * fallback engine would die with the unit's next stop. The warning goes to
 * stderr after every refusal has passed, and the install proceeds (see
 * scopeRequireWarningBlock).
 *
 * Both modes record in KM_SEEN whether the unit was loaded with a non-empty
 * ControlGroup. `recheck: true` mirrors checkKillModeCgroupRecheck in
 * `agent install-systemd`: same rule from fresh unit state, and a unit that was
 * loaded at the first check must stay readable — a failed show, a not-found
 * unit, an empty ControlGroup or a systemctl that went away all refuse instead
 * of installing mixed on an unconfirmed cgroup. The first check keeps its
 * pass-through for a unit it never saw, and resets the flag it hands over to 0
 * so a value inherited from the environment cannot leak into the re-check.
 *
 * Safe under `set -eu`: every variable is assigned before use and every
 * command that can fail is guarded. Exits 1 on a refusal, otherwise falls
 * through.
 */
export function renderSystemdKillModeGuard(opts: {
  unitName: string;
  cgroupRoot?: string;
  /** Fail closed when a unit loaded at the first check cannot be re-read.
   *  Defaults to false. */
  recheck?: boolean;
}): string {
  const unitName = rejectShellBreakout(opts.unitName, "unitName");
  const cgroupRoot = rejectShellBreakout(opts.cgroupRoot ?? DEFAULT_CGROUP_ROOT, "cgroupRoot");
  const recheck = opts.recheck ?? false;
  // The re-check reads the flag the first check left in the same shell, so it
  // must not clobber it. The first check resets it outright: a KM_SEEN=1
  // inherited from the caller's environment must not turn a unit neither check
  // saw into a refusal.
  const seenInit = recheck ? "" : `${SEEN_FLAG}=0\n`;
  const unloadedBranch = recheck ? couldNotReReadBranch("  elif", "    ") : "";
  const missingSystemctlBranch = recheck ? couldNotReReadBranch("elif", "  ") : "";
  const dropInCheck = recheck ? "" : `${dropInScopeBlock()}\n`;
  const managerCheck = recheck ? "" : `${managerEnvCheckBlock().join("\n")}\n`;
  const managerOffRefusal = recheck ? "" : `${managerOffRefusalBlock().join("\n")}\n`;
  const scopeWarning = recheck ? "" : `${scopeRequireWarningBlock().join("\n")}\n`;
  return `# #806 phase 4: KillMode=mixed kills every process in the unit's cgroup.
# Refuse the install while anything other than the agent runs in there.
LLAMACTL_KM_UNIT='${unitName}'
LLAMACTL_KM_CGROUP_ROOT='${cgroupRoot}'
${seenInit}if command -v systemctl >/dev/null 2>&1; then
  KM_SHOW_OK=1
  LLAMACTL_KM_SHOW=$(systemctl --user show -p LoadState -p ActiveState -p MainPID -p ControlGroup -p DropInPaths "$LLAMACTL_KM_UNIT" 2>/dev/null) || { LLAMACTL_KM_SHOW=""; KM_SHOW_OK=0; }
  LLAMACTL_KM_LOAD=$(printf '%s\\n' "$LLAMACTL_KM_SHOW" | sed -n 's/^LoadState=//p')
  LLAMACTL_KM_MAIN=$(printf '%s\\n' "$LLAMACTL_KM_SHOW" | sed -n 's/^MainPID=//p')
  LLAMACTL_KM_CG=$(printf '%s\\n' "$LLAMACTL_KM_SHOW" | sed -n 's/^ControlGroup=//p')
  case "$LLAMACTL_KM_MAIN" in
    ''|*[!0-9]*) LLAMACTL_KM_MAIN=0 ;;
  esac
${managerCheck}${dropInCheck}${managerOffRefusal}  if [ "$LLAMACTL_KM_LOAD" = "loaded" ] && [ -n "$LLAMACTL_KM_CG" ]; then
    ${SEEN_FLAG}=1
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
${unloadedBranch}  fi
${scopeWarning}${missingSystemctlBranch}fi`;
}
