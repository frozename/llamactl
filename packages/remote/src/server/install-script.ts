/**
 * Install-script generator for Sprint I-α sub-slice 3.
 *
 * Central renders a platform-neutral POSIX shell script that:
 *   1. Detects the target's platform (uname -sm).
 *   2. Downloads the matching llamactl-agent binary from central's
 *      /artifacts endpoint (landed in sub-slice 4).
 *   3. Runs `llamactl-agent agent init --json --host=$RESOLVED_HOST`
 *      and captures stdout to get the bootstrap blob.
 *   4. POSTs `{ bootstrapToken, blob, nodeName }` to central's
 *      /register endpoint (sub-slice 2).
 *   5. Prints success + a pointer at the service setup step
 *      (launchd/systemd templates, sub-slice 5).
 *
 * `?killMode=mixed` (also `generateInstallScript({ killMode })`) is opt-in
 * (#806 phase 4): it renders the systemd unit with KillMode=mixed and runs
 * a cgroup guard before the download and again before the unit write — an
 * engine can join the agent cgroup while the binary downloads and the node
 * registers. The first guard also checks systemd-listed drop-ins and the
 * systemd user manager environment — the manager read runs only when the unit
 * show succeeded, unlike `agent install-systemd`, which reads it
 * unconditionally. The first guard also warns, without refusing, unless
 * LLAMACTL_ENGINE_SCOPE resolves to exactly `require`. A refusal exits the
 * script: at the first check nothing has been written or registered, at the
 * second the node stays registered and the
 * existing unit keeps its KillMode. The re-check fails closed: a unit that was
 * loaded at the first check and cannot be re-read afterwards (a failed show, a
 * not-found unit, an empty ControlGroup, or no systemctl at all) is refused
 * rather than installed mixed on an unconfirmed cgroup. Without mixed the
 * script keeps the KillMode=process unit and renders byte-identically to
 * before.
 *
 * Tests exercise `generateInstallScript` as a pure function; the
 * handler wires it to a live Bun.serve route that looks up the
 * token for context + renders the script.
 */

import { type BootstrapToken, findBootstrapTokenByPlaintext } from "../config/bootstrap-tokens.js";
import {
  generateLaunchdPlist,
  generateSystemdUnit,
  LAUNCHD_LABEL,
  renderSystemdKillModeGuard,
} from "./service-templates.js";

export interface GenerateInstallScriptOptions {
  /** Plaintext bootstrap token. Embedded in the script verbatim; the
   *  target host POSTs it to /register. */
  token: string;
  /** URL the target host reaches central at — same value the token
   *  record stores. Trailing slash tolerated. */
  centralUrl: string;
  /** kubeconfig name for the new node. */
  nodeName: string;
  /** systemd KillMode for the rendered unit. #806 phase 4: mixed is safe only
   *  while every engine runs in its own systemd scope; the rendered script
   *  guards the cgroup before the download and again before the unit write.
   *  The first guard warns, without refusing, unless LLAMACTL_ENGINE_SCOPE
   *  resolves to exactly `require`. Defaults to process. */
  killMode?: "process" | "mixed";
  /** cgroup mount root, forwarded to the KillMode=mixed guard. Internal / test
   *  seam — handleInstallScript never reads it from the query string.
   *  Defaults to /sys/fs/cgroup. */
  cgroupRoot?: string;
}

const SYSTEMD_UNIT_NAME = "llamactl-agent.service";

/** The preinstall mixed-mode guard block, leading blank line included so the
 *  default (process) render keeps its exact pre-#806 bytes. */
function killModeGuardBlock(killMode: "process" | "mixed", cgroupRoot?: string): string {
  if (killMode !== "mixed") return "";
  const guard = renderSystemdKillModeGuard({
    unitName: SYSTEMD_UNIT_NAME,
    ...(cgroupRoot !== undefined ? { cgroupRoot } : {}),
  });
  return `\nif [ "$(uname -s)" = "Linux" ]; then\n${guard}\nfi`;
}

/** The same mixed-mode guard re-emitted inside the Linux) case, right before
 *  the unit write (#806), in its fail-closed form: a unit the first check saw
 *  loaded has to still be readable, or the cgroup guard is unconfirmed and the
 *  write is refused. Empty for process, whose render stays byte-identical; a
 *  refusal there leaves the node registered and the existing unit untouched. */
function killModeRecheckBlock(killMode: "process" | "mixed", cgroupRoot?: string): string {
  if (killMode !== "mixed") return "";
  const guard = renderSystemdKillModeGuard({
    unitName: SYSTEMD_UNIT_NAME,
    ...(cgroupRoot !== undefined ? { cgroupRoot } : {}),
    recheck: true,
  });
  return `\n# Re-check the cgroup guard right before the unit write: an engine can
# join the agent cgroup during the download, init and register steps, and a unit
# that was loaded at the first check must still be readable — a unit that cannot
# be re-read now fails closed instead of installing mixed unguarded.
${guard}`;
}

function sanitizeSingleLine(value: string): string {
  // All values land inside single-quoted shell strings. Reject any
  // embedded single quote early rather than producing malformed
  // shell. Every legitimate token/URL/name is alphanumeric + a small
  // symbol set, so this is a safe policy not an arbitrary one.
  if (value.includes("'")) {
    throw new Error("install-script value may not contain single quotes");
  }
  if (/[\n\r]/.test(value)) {
    throw new Error("install-script value may not contain newlines");
  }
  return value;
}

export function generateInstallScript(opts: GenerateInstallScriptOptions): string {
  const token = sanitizeSingleLine(opts.token);
  const centralUrl = sanitizeSingleLine(opts.centralUrl.replace(/\/$/, ""));
  const nodeName = sanitizeSingleLine(opts.nodeName);
  const killMode = opts.killMode ?? "process";
  const shell = "$";
  // The templates are rendered at install-time on the target host so
  // $INSTALL_DIR / $AGENT_BIN / $LOG_DIR come out correct per-host.
  // Rendering on central and baking the paths in would mis-template
  // for operators who override LLAMACTL_INSTALL_DIR.
  const launchdTemplate = generateLaunchdPlist({
    binaryPath: "__BIN__",
    agentDir: "__DIR__",
    logDir: "__LOG__",
  });
  const systemdTemplate = generateSystemdUnit({
    binaryPath: "__BIN__",
    agentDir: "__DIR__",
    logDir: "__LOG__",
    killMode,
  });
  return `#!/bin/sh
# llamactl install-agent — generated by central for node '${nodeName}'.
# Pipe to sh on the target host:
#   curl -fsSL '${centralUrl}/install-agent.sh?token=<t>' | sh
set -eu

TOKEN='${token}'
CENTRAL_URL='${centralUrl}'
NODE_NAME='${nodeName}'

INSTALL_DIR="${shell}{LLAMACTL_INSTALL_DIR:-${shell}HOME/.llamactl}"
mkdir -p "$INSTALL_DIR/bin"

# Resolve a sensible --host SAN for the self-signed cert.
RESOLVED_HOST="${shell}{LLAMACTL_AGENT_HOST:-${shell}(hostname)}"
if [ -z "$RESOLVED_HOST" ]; then RESOLVED_HOST="127.0.0.1"; fi

case "$(uname -sm)" in
  "Darwin arm64") PLATFORM="darwin-arm64" ;;
  "Darwin x86_64") PLATFORM="darwin-x64" ;;
  "Linux x86_64") PLATFORM="linux-x64" ;;
  "Linux aarch64") PLATFORM="linux-arm64" ;;
  *) echo "llamactl install-agent: unsupported platform: $(uname -sm)" >&2; exit 1 ;;
esac${killModeGuardBlock(killMode, opts.cgroupRoot)}

AGENT_BIN="$INSTALL_DIR/bin/llamactl-agent"
echo "llamactl install-agent: downloading agent binary to $AGENT_BIN"
curl -fsSL "$CENTRAL_URL/artifacts/agent/$PLATFORM" -o "$AGENT_BIN"
chmod +x "$AGENT_BIN"

echo "llamactl install-agent: initializing agent config"
INIT_JSON=$("$AGENT_BIN" agent init --dir="$INSTALL_DIR" --name="$NODE_NAME" --host="$RESOLVED_HOST" --json)

# Extract the blob field from the single-line JSON without jq.
BLOB=$(printf '%s' "$INIT_JSON" | sed -n 's/.*"blob":"\\([^"]*\\)".*/\\1/p')
if [ -z "$BLOB" ]; then
  echo "llamactl install-agent: agent init did not emit a bootstrap blob" >&2
  exit 1
fi

echo "llamactl install-agent: registering with $CENTRAL_URL"
REGISTER_STATUS=$(curl -fsS -o "$INSTALL_DIR/register-response.json" -w '%{http_code}' \\
  -X POST "$CENTRAL_URL/register" \\
  -H 'content-type: application/json' \\
  --data "{\\"bootstrapToken\\":\\"$TOKEN\\",\\"nodeName\\":\\"$NODE_NAME\\",\\"blob\\":\\"$BLOB\\"}" || echo "000")

if [ "$REGISTER_STATUS" != "200" ]; then
  echo "llamactl install-agent: /register returned HTTP $REGISTER_STATUS" >&2
  cat "$INSTALL_DIR/register-response.json" >&2 || true
  exit 1
fi

echo "llamactl install-agent: $NODE_NAME registered."

LOG_DIR="$INSTALL_DIR/logs"
mkdir -p "$LOG_DIR"

case "$(uname -s)" in
  Darwin)
    PLIST_PATH="$HOME/Library/LaunchAgents/${LAUNCHD_LABEL}.plist"
    mkdir -p "$(dirname "$PLIST_PATH")"
    cat > "$PLIST_PATH" <<'__LLAMACTL_PLIST_EOF__'
${launchdTemplate}__LLAMACTL_PLIST_EOF__
    # Substitute placeholders with the concrete per-host paths.
    sed -i.bak \\
      -e "s|__BIN__|$AGENT_BIN|g" \\
      -e "s|__DIR__|$INSTALL_DIR|g" \\
      -e "s|__LOG__|$LOG_DIR|g" \\
      "$PLIST_PATH" && rm -f "$PLIST_PATH.bak"
    echo "llamactl install-agent: wrote $PLIST_PATH"
    launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
    launchctl load "$PLIST_PATH"
    echo "llamactl install-agent: LaunchAgent loaded. Service label: ${LAUNCHD_LABEL}"
    ;;
  Linux)
    UNIT_PATH="$HOME/.config/systemd/user/llamactl-agent.service"
    mkdir -p "$(dirname "$UNIT_PATH")"${killModeRecheckBlock(killMode, opts.cgroupRoot)}
    cat > "$UNIT_PATH" <<'__LLAMACTL_UNIT_EOF__'
${systemdTemplate}__LLAMACTL_UNIT_EOF__
    sed -i \\
      -e "s|__BIN__|$AGENT_BIN|g" \\
      -e "s|__DIR__|$INSTALL_DIR|g" \\
      -e "s|__LOG__|$LOG_DIR|g" \\
      "$UNIT_PATH"
    echo "llamactl install-agent: wrote $UNIT_PATH"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload
      systemctl --user enable --now llamactl-agent.service
      echo "llamactl install-agent: systemd user service enabled + started."
      echo "Hint: headless hosts want 'loginctl enable-linger ${shell}USER' so the service"
      echo "      survives logout."
    else
      echo "llamactl install-agent: systemctl not found — enable the unit manually." >&2
    fi
    ;;
  *)
    echo "llamactl install-agent: unsupported OS $(uname -s); unit file not installed." >&2
    echo "run '$AGENT_BIN agent serve --dir=$INSTALL_DIR' under your service manager of choice."
    ;;
esac

echo ""
echo "llamactl install-agent: done. Logs at $LOG_DIR/llamactl-agent.{log,err}."
`;
}

export interface InstallScriptHandlerOptions {
  bootstrapTokensDir?: string;
}

export function handleInstallScript(
  req: Request,
  opts: InstallScriptHandlerOptions = {},
): Response {
  if (req.method !== "GET") {
    return new Response("method not allowed", { status: 405 });
  }
  const url = new URL(req.url);
  const token = url.searchParams.get("token");
  if (!token) {
    return new Response("# llamactl install-agent: ?token=<t> query param required\nexit 1\n", {
      status: 400,
      headers: { "content-type": "text/x-shellscript" },
    });
  }
  // #806 phase 4: killMode is a render option, not a secret; validate it
  // before the token lookup so a bad value never reaches the renderer.
  const killMode = url.searchParams.get("killMode");
  if (killMode !== null && killMode !== "process" && killMode !== "mixed") {
    return new Response("# llamactl install-agent: killMode must be process or mixed\nexit 1\n", {
      status: 400,
      headers: { "content-type": "text/x-shellscript" },
    });
  }
  const found = findBootstrapTokenByPlaintext(token, opts.bootstrapTokensDir);
  if (!found) {
    return new Response("# llamactl install-agent: unknown or unknown-format token\nexit 1\n", {
      status: 401,
      headers: { "content-type": "text/x-shellscript" },
    });
  }
  // We DO NOT validate expiry / used state here — /register is where
  // that lives. If the operator scripts the install over a long
  // duration the script body is still good to inspect; the actual
  // /register POST will reject an exhausted token.
  return renderResponse(found.record, token, killMode ?? "process");
}

function renderResponse(
  record: BootstrapToken,
  token: string,
  killMode: "process" | "mixed",
): Response {
  const body = generateInstallScript({
    token,
    centralUrl: record.centralUrl,
    nodeName: record.nodeName,
    killMode,
  });
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/x-shellscript",
      // Conservative cache headers — the script embeds secrets.
      "cache-control": "no-store",
    },
  });
}
