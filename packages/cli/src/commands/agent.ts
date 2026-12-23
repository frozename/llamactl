import { createSecretResolver, type SecretResolver } from "@llamactl/core/config/secret";
import { findTcpListenerAddresses } from "@llamactl/core/probe";
import {
  agentConfig as agentConfigMod,
  auth,
  createChatCompletionsAdmission,
  type RequestAdmission,
  residencyLeasesEnabled,
  startAgentServer,
  startManagedAgentServer,
  tls,
} from "@llamactl/remote";
import { hostname } from "node:os";
import { join } from "node:path";

import { access } from "../safe-fs-promises.js";
import {
  chmodSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "../safe-fs.js";
import { readBearerFile } from "./agent-bearer-file.js";
import { buildPeerColdGatewayOptions } from "./agent-peer-cold-gateway.js";
import {
  collectAgentStatus,
  defaultDescribeService,
  formatAgentStatus,
  readCertSans,
} from "./agent-status.js";
import { writeTokenFile } from "./agent-token.js";
import { keychainBearerRefProblem, keychainRefShapeError } from "./bearer-ref.js";
import { runHeal } from "./heal.js";

// #289: default bearer files inside the agent dir, slotted between the
// *_FILE env vars and the plain bearer env vars.
const DEFAULT_DIAL_BEARER_FILE = "tunnel-bearer";
const DEFAULT_CENTRAL_BEARER_FILE = "tunnel-central-bearer";

const USAGE = `Usage: llamactl agent <subcommand>

Subcommands:
  init [--dir=<path>] [--host=<host>] [--port=<n>] [--name=<node>] [--bind=<host>] [--san=<host,...>] [--no-loopback-san] [--force] [--json]
      Generate a TLS cert + bearer token, write agent.yaml.
      Default output is a human-readable summary + a 'llamactl node add'
      bootstrap line. With --json emits a single-line JSON record
      (configPath, nodeName, bindHost, port, fingerprint, blob) so the
      install-agent.sh flow can capture stdout and shell-extract the
      bootstrap blob without jq.
  rotate-token [--dir=<path>] [--name=<name>] [--host=<host>] [--token-out=<path>] [--grace=<duration>] [--json]
      Rotate the bearer token without touching the TLS cert/key. Reads
      agent.yaml, generates a fresh token, updates tokenHash, and emits
      a bootstrap blob containing the new token plus the unchanged cert
      + fingerprint. Use this when the kubeconfig token drifts from
      agent.yaml's tokenHash but the cert pin is still valid — much
      cheaper than a full 'agent init'. Restart the agent after rotating
      so it loads the new tokenHash. The default --host is 127.0.0.1;
      override when the operator's kubeconfig records a different
      advertised endpoint. With --grace the previous token is recorded in
      bearerTokens as a named token 'rotated-<epoch-ms>' and keeps
      authenticating until it expires, so clients can switch over; the
      agent still needs a restart to load the new primary, and expired
      rotated-* entries stay in agent.yaml until revoked.
  set-token (--hash=<sha256-hex> | --token-file=<path>) [--dir=<path>]
      Adopt an externally issued token (e.g. a central's cluster token)
      as agent.yaml's tokenHash, keeping the TLS cert/key. Writes the
      previous agent.yaml to agent.yaml.bak first. Restart the agent
      after setting it so it loads the new tokenHash.
   rotate-cert [--dir=<path>] [--host=<host>] [--san=<host,...>] [--no-loopback-san] [--token-file=<path>] [--json]
       Rotate the TLS cert/key without touching the bearer token. Reads
       agent.yaml, generates a fresh cert with the requested SANs (e.g.
       to add a LAN IP) and updates only the pinned fingerprint. Pass
       --token-file=<path> holding the current plaintext token to also
       emit a bootstrap blob; without it the control plane still pins
       the old cert. Restart the agent afterwards so it loads the new
       cert.
   serve [--dir=<path>] [--bind=<host>] [--host=<host>] [--port=<n>] [--no-auth]
        [--dial-central=<wss-url>] [--central-bearer=<token>
                          | --central-bearer-file=<abs path>
                          | --central-bearer-ref=keychain:<service>/<account>]
        [--tunnel-node-name=<name>]
        [--tunnel-central=true] [--tunnel-bearer=<token>
                          | --tunnel-bearer-file=<abs path>
                          | --tunnel-bearer-ref=keychain:<service>/<account>]
        [--tunnel-journal=<path>] [--fleet-journal=<path>]
      Run the node agent (blocks until SIGINT/SIGTERM).
      With --dial-central + --central-bearer (or --central-bearer-file),
      the agent additionally dials a central's /tunnel endpoint so its
      tRPC router is reachable through the reverse tunnel. The dial
      bearer is taken from the first source present, in order:
      --central-bearer, then --central-bearer-file, then a 0600 file
      named by LLAMACTL_TUNNEL_BEARER_FILE, then <dir>/tunnel-bearer
      (0600 required), then the plain LLAMACTL_TUNNEL_BEARER env var
      (deprecated; prefer a file so the token never lands in a unit
      file or process env).
      With --tunnel-central=true + --tunnel-bearer (or
      --tunnel-bearer-file), the agent mounts /tunnel (WS upgrade) and
      /tunnel-relay on itself so NAT'd nodes can dial in. The central
      bearer is taken from the first source present, in order:
      --tunnel-bearer, then --tunnel-bearer-file, then a 0600 file
      named by LLAMACTL_TUNNEL_CENTRAL_BEARER_FILE, then
      <dir>/tunnel-central-bearer (0600 required), then the plain
      LLAMACTL_TUNNEL_CENTRAL_BEARER env var (deprecated).
      --central-bearer-ref / --tunnel-bearer-ref take a
      keychain:<service>/<account> reference (macOS only, resolved with
      /usr/bin/security find-generic-password) so the token never enters a
      plist, a unit file, a command line or the process env. A ref is an
      explicit source, equal in rank to the literal and file flags (the
      three must not be combined) and it wins over the *_FILE env vars,
      the agent-dir default file and the plain env var. Only keychain:
      refs are accepted: env:/$ refs put the token back in the env and
      file: refs would bypass the 0600 check.
      --tunnel-journal overrides the JSONL audit path for tunnel
      events (default ~/.llamactl/tunnel/journal.jsonl, also
      settable via LLAMACTL_TUNNEL_JOURNAL).
      --fleet-journal overrides the JSONL fleet journal that
      GET /v1/fleet/snapshot serves (default
      DEV_STORAGE/fleet-supervisor/journal.jsonl, falling back to
      ~/.llamactl/fleet-supervisor/journal.jsonl when DEV_STORAGE is
      unset). Point it at the journal the fleet-supervisor writes so
      the agent serves fresh snapshots, not a DEV_STORAGE-dependent
      default.
  status [--dir=<path>] [--host=<host>] [--json]
      Report the agent config, whether /healthz answers, a loopback-only
      bind, and cert expiry + SAN coverage of the advertised host.
  heal [flags]
      Run the self-healing loop (observe + journal + plan/execute).
      See 'llamactl agent heal --help' for full flag set. Also
      available as the top-level alias 'llamactl heal'.
  install-launchd [--scope=user|system] [--binary=<path> | --from-release=<tag> | --from-source]
                  [--install-path=<path>] [--dir=<path>] [--log-dir=<path>]
                  [--env=KEY=VAL]... [--label=<label>] [--repo=<owner/repo>]
                  [--dial-central=<url>] [--tunnel-node-name=<name>]
                  [--central-bearer-file=<abs path>] [--tunnel-bearer-file=<abs path>]
                  [--dry-run] [--force]
      macOS only. Resolve an agent binary (existing path, GitHub release,
      or local bun build --compile), render a launchd plist, write it to
      ~/Library/LaunchAgents (user) or /Library/LaunchDaemons (system),
      and load it via launchctl. --dry-run prints the plist + launchctl
      plan without touching disk. --env rejects secret-looking keys; keep
      the tunnel bearer in a 0600 file and pass it via
      --central-bearer-file / --tunnel-bearer-file instead.
  install-systemd [--scope=user|system] [--binary=<path> | --from-release=<tag> | --from-source]
                  [--install-path=<path>] [--dir=<path>] [--bind=<host>] [--port=<n>]
                  [--log-dir=<path>] [--env=KEY=VAL]... [--env-file=<path>]...
                  [--repo=<owner/repo>] [--dry-run] [--force]
      Linux only. Resolve an agent binary (existing path, GitHub release,
      or local bun build --compile), render a systemd unit, write it to
      ~/.config/systemd/user (user) or /etc/systemd/system (system), and
      enable + restart it via systemctl. --dry-run prints the unit +
      systemctl plan without touching disk.
  migrate-tunnel-bearer <unit-path> [--write] [--dir=<abs path>]
      Move LLAMACTL_TUNNEL_BEARER / LLAMACTL_TUNNEL_CENTRAL_BEARER out
      of a launchd plist or systemd unit into <dir>/tunnel-bearer /
      <dir>/tunnel-central-bearer (0600). Dry run unless --write is
      passed; the token is never printed and the service is never
      restarted — only the reload hint is shown.
  token <subcommand>
      Manage named operator bearer tokens (add / list / revoke / rename). Each
      named token authenticates the agent's authed API routes exactly
      as the primary bearer does, and can be revoked on its own; the
      agent re-reads them per request, so add and revoke apply without
      a restart. See 'llamactl agent token --help'.
  sandbox-credential <subcommand>
      Manage sandbox client credentials: issue, revoke, list, init-exec-key,
      authorized-keys-line. See 'llamactl agent sandbox-credential --help'.
  sandbox-exec --dir <abs path> --client <id>
      SSH forced command (data plane); reads SSH_ORIGINAL_COMMAND and no other
      environment variable. 'sandbox-credential authorized-keys-line' writes it.
  rpc-doctor [--node=<name>] [--json]
      Verify $LLAMA_CPP_BIN/rpc-server is available for tensor-parallel
      workloads. Checks the local node by default; pass --node=<name>
      to dispatch through the rpcServerDoctor tRPC procedure on a
      remote node. --json emits the raw result for tooling. Exit 0 on
      ok, 1 otherwise.
  cli <subcommand>
      CLI subscription backends (claude-pro, codex-plus, etc.). See
      'llamactl agent cli --help' for subcommands. Today: \`doctor\`
      probes every declared binding and reports health; exit 2 when
      any binding is unhealthy (CI quality-gate semantics).

All state lives under $LLAMACTL_AGENT_DIR or $DEV_STORAGE or ~/.llamactl.
`;

const DIR_FLAG_HELP = `  --dir=<path>     Agent state dir holding agent.yaml, cert and key
                   (default: $LLAMACTL_AGENT_DIR, else $DEV_STORAGE, else ~/.llamactl)`;

const INIT_USAGE = `Usage: llamactl agent init [flags]

Generate a TLS cert + bearer token and write agent.yaml.

Flags:
${DIR_FLAG_HELP}
  --host=<host>    Hostname/IP this node advertises externally (default: 127.0.0.1)
  --port=<n>       Port the agent listens on (default: 7843)
  --name=<node>    Node name recorded in agent.yaml (default: this machine's hostname)
  --bind=<host>    Address the agent binds to (default: 127.0.0.1; pass 0.0.0.0 to accept remote connections)
  --san=<host,...> Certificate SANs; repeatable, comma lists ok
                   (--host is always included; default: the --host and --bind values).
                   127.0.0.1, ::1 and localhost are also added when
                   --bind is a wildcard or loopback address.
  --no-loopback-san  Do not add the loopback SANs on a wildcard bind
  --force          Re-init over an existing agent.yaml: move agent.yaml,
                   agent.crt and agent.key into
                   <dir>/agent-backup-<timestamp>-XXXXXX/ first
                   (mints a new cert and token)
  --json           Emit a single-line JSON record instead of the human summary
  -h, --help       Show this help
`;

const ROTATE_TOKEN_USAGE = `Usage: llamactl agent rotate-token [flags]

Rotate the bearer token in agent.yaml, keeping the TLS cert/key.
Restart the agent after rotating the primary token. Named tokens reload on the next request.

Flags:
${DIR_FLAG_HELP}
  --name=<name>    Rotate only this named bearer. Its expiry also bounds any grace period.
  --host=<host>    Host recorded in the emitted bootstrap URL (default: 127.0.0.1); when passed, recorded in agent.yaml for agent status
  --token-out=<path>  Also write the new bearer token to <path> (mode 0600)
  --grace=<duration>  Keep the previous token authenticating for this long
                   (a positive duration up to 365d like 30m, 12h or 7d).
                   With --grace the previous token is recorded in
                   bearerTokens as a named token 'rotated-<epoch-ms>' and
                   keeps authenticating until it expires, so clients can
                   switch over. The agent still needs a restart to load
                   the new primary; expired rotated-* entries stay in
                   agent.yaml until revoked with 'agent token revoke'.
  --json           Emit a single-line JSON record instead of the human summary
  -h, --help       Show this help
`;

const SET_TOKEN_USAGE = `Usage: llamactl agent set-token (--hash=<sha256-hex> | --token-file=<path>) [flags]

Adopt an externally issued token as agent.yaml's tokenHash, keeping the
TLS cert/key. The previous agent.yaml is written to agent.yaml.bak.
Restart the agent afterwards so it loads the new tokenHash.

Flags (exactly one of --hash or --token-file is required):
${DIR_FLAG_HELP}
  --hash=<hex>       SHA-256 hex of the new bearer token
  --token-file=<path>  File holding the new bearer token; hashed locally,
                     never printed
  -h, --help         Show this help
`;

const ROTATE_CERT_USAGE = `Usage: llamactl agent rotate-cert [flags]

Rotate the TLS cert/key in agent.yaml, keeping the bearer token.
Restart the agent afterwards so it loads the new cert.

Flags:
${DIR_FLAG_HELP}
  --host=<host>    Cert CN and host in the emitted bootstrap URL (default: 127.0.0.1); when passed, recorded in agent.yaml for agent status
  --san=<host,...> Certificate SANs; repeatable (default: the --host and bindHost).
                   127.0.0.1, ::1 and localhost are also added when
                   agent.yaml's bindHost is a wildcard or loopback address.
  --no-loopback-san  Do not add the loopback SANs on a wildcard or loopback bind
  --token-file=<path>
                   File holding the current plaintext token. Verified
                   against tokenHash before any write; when it matches,
                   a bootstrap blob is emitted.
  --json           Emit a single-line JSON record instead of the human summary
  -h, --help       Show this help
`;

const SERVE_USAGE = `Usage: llamactl agent serve [flags]

Run the node agent (blocks until SIGINT/SIGTERM).

The optional agent.yaml managedPeerColdGateway block enables bounded peer
cold V1 for exact model IDs when LLAMACTL_UNIFIED_PROXY=1.

Flags:
${DIR_FLAG_HELP}
  --bind=<host>    Address to bind (alias: --host; default: bindHost from agent.yaml)
  --port=<n>       Port to listen on (default: port from agent.yaml)
  --no-auth        Disable bearer auth; only allowed on a loopback bind
  --dial-central=<wss-url>    Dial a central's /tunnel endpoint
  --central-bearer=<token>    Tunnel bearer for --dial-central
  --central-bearer-file=<abs path>
                              0600 file holding the dial-side tunnel
                              bearer. Precedence: --central-bearer, then
                              --central-bearer-file, then the 0600 file
                              named by LLAMACTL_TUNNEL_BEARER_FILE, then
                              <dir>/tunnel-bearer when present (0600
                              required), then LLAMACTL_TUNNEL_BEARER
                              (deprecated; prefer a file under
                              launchd/systemd so the token never lands in
                              a unit file or process env).
  --central-bearer-ref=keychain:<service>/<account>
                              Read the dial-side bearer from the macOS
                              login keychain (/usr/bin/security
                              find-generic-password); macOS only. An
                              explicit source, equal in rank to
                              --central-bearer and
                              --central-bearer-file (never combine
                              them): when set it is the source and the
                              env and agent-dir fallbacks do not apply.
                              Only keychain: refs are accepted.
  --tunnel-node-name=<name>   Identity in the tunnel hello frame
                              (default: nodeName from agent.yaml)
  --tunnel-central=true       Mount /tunnel and /tunnel-relay so NAT'd nodes can dial in
  --tunnel-bearer=<token>     Bearer for --tunnel-central
  --tunnel-bearer-file=<abs path>
                              0600 file holding the central bearer.
                              Precedence: --tunnel-bearer, then
                              --tunnel-bearer-file, then the 0600 file
                              named by LLAMACTL_TUNNEL_CENTRAL_BEARER_FILE,
                              then <dir>/tunnel-central-bearer when present
                              (0600 required), then
                              LLAMACTL_TUNNEL_CENTRAL_BEARER (deprecated;
                              prefer a file under launchd/systemd so the
                              token never lands in a unit file or process
                              env).
  --tunnel-bearer-ref=keychain:<service>/<account>
                              Read the central-side bearer from the
                              macOS login keychain (/usr/bin/security
                              find-generic-password); macOS only. An
                              explicit source, equal in rank to
                              --tunnel-bearer and
                              --tunnel-bearer-file (never combine
                              them): when set it is the source and the
                              env and agent-dir fallbacks do not apply.
                              Only keychain: refs are accepted.
  --tunnel-journal=<path>     Tunnel audit JSONL (default: ~/.llamactl/tunnel/journal.jsonl,
                              or LLAMACTL_TUNNEL_JOURNAL)
  --fleet-journal=<path>      Fleet journal served at GET /v1/fleet/snapshot
                              (default: DEV_STORAGE/fleet-supervisor/journal.jsonl,
                              else ~/.llamactl/fleet-supervisor/journal.jsonl)
  --runtime-role=<role>       Per-role runtime identity: a-z, 0-9, _ or -,
                              1-32 characters, starting with a letter
  --memory-budget-bytes=<n>   Memory budget for the role, a positive integer
                              byte count
  -h, --help       Show this help

Environment:
  LLAMACTL_MANAGED_RESIDENCY  "1" delegates engine lifecycle to this agent.
                              Requires a finite local NodeRun budget and
                              authenticated, isolated operation. Off by default.
  LLAMACTL_RESIDENCY_LEASES   "1"/"true" publishes one residency lease
                              registry at start (opt-in, off by default).
  LLAMACTL_RESIDENCY_SESSION_IDLE_MS
                              Session idle timeout in milliseconds: a
                              positive integer up to
                              Number.MAX_SAFE_INTEGER. Publishes a session
                              refcount registry when leases are enabled by
                              LLAMACTL_RESIDENCY_LEASES, managed residency,
                              or execution admission groups. The registries
                              install once the listener binds. Invalid or
                              unused timeouts are ignored with a startup
                              warning.
  LLAMACTL_CHAT_ADMISSION_MAX_EXECUTIONS
                              Inference admission concurrency cap: a positive
                              integer (opt-in, off by default). One cap is
                              shared by every POST /v1/chat/completions,
                              /v1/messages and /v1/responses admitted at this
                              agent, peer-routed and via/RAG included. When
                              set, the agent holds one admission slot for the
                              lifetime of every admitted request and refuses
                              overload with 429/503 instead. Absent or a
                              non-positive integer disables the gate.
  LLAMACTL_CHAT_ADMISSION_MAX_QUEUED
                              Queue cap for that same shared admission: a
                              positive integer, default 16. Read only when
                              LLAMACTL_CHAT_ADMISSION_MAX_EXECUTIONS is
                              valid; an invalid value falls back to 16.
  LLAMACTL_ENGINE_SCOPE       "off" keeps agent-launched engines on direct
                              spawns; "on" or unset lets a Linux agent launch
                              each engine in its own transient systemd user
                              scope. "require" makes that scope mandatory: a
                              launch that cannot establish one fails instead
                              of falling back to a direct spawn. Any other
                              value is treated as on, with a startup warning.
                              Non-Linux hosts always spawn directly.
  LLAMACTL_AGENT_RUNTIME_ROLE Per-role runtime identity (env fallback for
                              --runtime-role).
  LLAMACTL_AGENT_MEMORY_BUDGET_BYTES
                              Memory budget in bytes (env fallback for
                              --memory-budget-bytes).
`;

const STATUS_USAGE = `Usage: llamactl agent status [flags]

Report the agent config, whether /healthz answers, a loopback-only
bind, cert expiry + SAN coverage of the advertised host, and the
launchd label or systemd unit (user, then system scope) that manages the agent.
The report lists the addresses the running listener actually bound, and warns
when none matches agent.yaml's bindHost (an IP, wildcard or localhost bindHost
only).

Flags:
${DIR_FLAG_HELP}
  --host=<host>    Host remote clients dial, to check cert SAN coverage (default: the host recorded in agent.yaml by agent init, or by rotate-token/rotate-cert --host)
  --json           Emit a single-line JSON record instead of the human summary
  -h, --help       Show this help
`;

// #367: per-role runtime memory identity. Role is a lowercase identifier
// (a-z, 0-9, _ or -) up to 32 characters, starting with a letter. Budget
// is a positive integer byte count, validated before the server starts.
const RUNTIME_ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ROLE_HINT = "(expected 1-32 characters of a-z, 0-9, _ or -, starting with a letter)";
const BUDGET_HINT = "(expected a positive integer byte count)";

function parseBudgetBytes(raw: string): number | { error: string } {
  if (!/^\d+$/.test(raw)) return { error: "expected a positive integer byte count" };
  const n = Number(raw);
  // #367: reject values above MAX_SAFE_INTEGER to avoid silent truncation.
  if (!Number.isFinite(n) || n <= 0 || !Number.isSafeInteger(n)) {
    return { error: "expected a positive integer byte count" };
  }
  return n;
}

function isHelpFlag(arg: string): boolean {
  return arg === "-h" || arg === "--help";
}

/**
 * Parse a positive integer from a string. Returns null for invalid values
 * (non-numeric, zero, negative, floating point, whitespace-prefixed).
 */
function parsePositiveInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed !== raw) return null;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n <= 0 || n > Number.MAX_SAFE_INTEGER) return null;
  if (String(n) !== trimmed) return null;
  return n;
}

// #210: a non-loopback advertised host on a loopback bind is unreachable remotely.
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  const stripped = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  if (stripped === "localhost" || stripped === "::1" || stripped === "::ffff:127.0.0.1") {
    return true;
  }
  return stripped.startsWith("127.") && /^[\d.]+$/.test(stripped);
}

// #210: null means no warning; the returned line always ends in "\n".
export function initBindWarning(
  host: string,
  bindHost: string,
  bindExplicit: boolean,
): string | null {
  if (bindExplicit || isLoopbackHost(host) || !isLoopbackHost(bindHost)) return null;
  return (
    `warning: advertised host ${host} is not reachable from other machines: ` +
    `the agent binds ${bindHost}. Pass --bind=0.0.0.0 (or --bind=${host}) so ` +
    `'llamactl node add' on a remote control plane can connect.\n`
  );
}

// #210: `agent serve` on a loopback bind whose cert names a non-loopback host.
export function serveBindWarning(bindHost: string, certSans: readonly string[]): string | null {
  if (!isLoopbackHost(bindHost)) return null;
  const advertised = certSans.filter(
    (san) => san !== "0.0.0.0" && san !== "::" && !isLoopbackHost(san),
  );
  if (advertised.length === 0) return null;
  return (
    `warning: agent binds ${bindHost} (loopback only) but its cert names ${advertised.join(", ")}: ` +
    `remote control planes cannot connect. Pass --bind=0.0.0.0 (or --bind=<host>) to accept remote connections.\n`
  );
}

/** Injection surface for #976: tests drive `agent init` without spawning openssl. */
export interface AgentCommandDeps {
  generateSelfSignedCert?: typeof tls.generateSelfSignedCert;
}

export async function runAgent(args: string[], deps: AgentCommandDeps = {}): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "init":
      return await runInit(rest, deps.generateSelfSignedCert);
    case "rotate-token":
      return await runRotateToken(rest);
    case "set-token":
      return runSetToken(rest);
    case "rotate-cert":
      return await runRotateCert(rest);
    case "serve":
      return await runServe(rest);
    case "status":
      return await runStatus(rest);
    case "heal":
      return await runHeal(rest);
    case "install-launchd": {
      const { runAgentInstallLaunchd } = await import("./agent-install/index.js");
      return await runAgentInstallLaunchd(rest);
    }
    case "install-systemd": {
      const { runAgentInstallSystemd } = await import("./agent-install/systemd.js");
      return await runAgentInstallSystemd(rest);
    }
    case "migrate-tunnel-bearer": {
      const { runAgentMigrateTunnelBearer } = await import("./agent-migrate-tunnel-bearer.js");
      return await runAgentMigrateTunnelBearer(rest);
    }
    case "update": {
      const { runAgentUpdate } = await import("./agent-update.js");
      return await runAgentUpdate(rest);
    }
    case "rollback": {
      const { runAgentRollback } = await import("./agent-rollback.js");
      return await runAgentRollback(rest);
    }
    case "rpc-doctor": {
      const { runRpcDoctor } = await import("./agent-rpc-doctor.js");
      return await runRpcDoctor(rest);
    }
    case "token": {
      const { runAgentToken } = await import("./agent-token.js");
      return await runAgentToken(rest);
    }
    case "sandbox-credential": {
      const { runAgentSandboxCredential } = await import("./agent-sandbox-credential.js");
      return await runAgentSandboxCredential(rest);
    }
    case "sandbox-exec": {
      const { runSandboxExec } = await import("./agent-sandbox-exec.js");
      return await runSandboxExec(rest);
    }
    case "cli": {
      const { runAgentCli } = await import("./cli-doctor.js");
      return await runAgentCli(rest);
    }
    case undefined:
    case "--help":
    case "-h":
    case "help":
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(`Unknown agent subcommand: ${sub}\n\n${USAGE}`);
      return 1;
  }
}

export interface InitFlags {
  dir: string;
  host: string; // the hostname/IP this node advertises externally
  port: number;
  nodeName: string;
  bindHost: string; // what Bun.serve binds to
  bindExplicit: boolean; // whether --bind was passed
  sans: string[]; // SANs baked into the cert
  loopbackSan: boolean; // add loopback SANs when the bind covers them
  json: boolean; // emit single-line JSON instead of human summary
  force: boolean; // --force: back up an existing agent.yaml/cert/key and re-init
}

// A wildcard or loopback bind still serves https://127.0.0.1, so certs
// minted for those binds must include loopback SANs or local clients
// that trust the cert fail verification (#217). Distinct from
// isLoopbackHost: a wildcard 0.0.0.0 or :: bind covers loopback but is
// not itself a loopback host.
function bindCoversLoopback(bindHost: string): boolean {
  if (
    bindHost === "0.0.0.0" ||
    bindHost === "::" ||
    bindHost === "::1" ||
    bindHost === "localhost" ||
    bindHost === "::ffff:127.0.0.1"
  ) {
    return true;
  }
  return bindHost.startsWith("127.");
}

const LOOPBACK_SANS = ["127.0.0.1", "::1", "localhost"];

function initCertSans(f: InitFlags, requestedSans: string[]): string[] {
  return f.loopbackSan && bindCoversLoopback(f.bindHost)
    ? dedupe([...requestedSans, ...LOOPBACK_SANS])
    : requestedSans;
}

function assignInitValueFlag(flags: InitFlags, k: string, v: string): string | null {
  switch (k) {
    case "--dir":
      flags.dir = v;
      break;
    case "--host":
      if (v.trim() === "") {
        return "agent init: --host requires a host; omit --host to use the default 127.0.0.1";
      }
      flags.host = v;
      break;
    case "--port": {
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n) || n < 0 || n > 65535) {
        return `agent init: invalid --port: ${v}`;
      }
      flags.port = n;
      break;
    }
    case "--name":
      flags.nodeName = v;
      break;
    case "--bind":
      flags.bindHost = v;
      flags.bindExplicit = true;
      break;
    case "--san":
      flags.sans.push(
        ...v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      break;
    default:
      return `agent init: unknown flag ${k}`;
  }
  return null;
}

export function parseInitFlags(args: string[]): InitFlags | { error: string } {
  const flags: InitFlags = {
    dir: agentConfigMod.defaultAgentDir(),
    host: "127.0.0.1",
    port: 7843,
    nodeName: hostname() || "local",
    bindHost: "127.0.0.1",
    bindExplicit: false,
    sans: [],
    loopbackSan: true,
    json: false,
    force: false,
  };
  for (const arg of args) {
    // --json, --force and --no-loopback-san are flag-only switches; the
    // rest are --key=value.
    if (arg === "--json") {
      flags.json = true;
      continue;
    }
    if (arg === "--force") {
      flags.force = true;
      continue;
    }
    if (arg === "--no-loopback-san") {
      flags.loopbackSan = false;
      continue;
    }
    const [k, v] = splitFlag(arg);
    if (v === undefined) return { error: `agent init: flag must be --key=value: ${arg}` };
    const err = assignInitValueFlag(flags, k, v);
    if (err !== null) return { error: err };
  }
  return flags;
}

export function resolveInitSans(f: Pick<InitFlags, "host" | "bindHost" | "sans">): string[] {
  // --host must always be in the cert: the bootstrap URL is https://<host>:<port>.
  return dedupe(f.sans.length > 0 ? [f.host, ...f.sans] : [f.host, f.bindHost]);
}

// #209: move the files init rewrites into a fresh timestamped subdir of the agent dir.
export function backupAgentState(
  dir: string,
  now: Date = new Date(),
): { backupDir: string; moved: string[] } {
  const stamp = now.toISOString().replaceAll(/[:.]/g, "-");
  const backupDir = mkdtempSync(join(dir, `agent-backup-${stamp}-`));
  const moved: string[] = [];
  for (const name of ["agent.yaml", "agent.crt", "agent.key"]) {
    const src = join(dir, name);
    if (!existsSync(src)) continue;
    renameSync(src, join(backupDir, name));
    moved.push(name);
  }
  return { backupDir, moved };
}

async function runInit(
  args: string[],
  generateCert: typeof tls.generateSelfSignedCert = tls.generateSelfSignedCert,
): Promise<number> {
  if (args.some(isHelpFlag)) {
    process.stdout.write(INIT_USAGE);
    return 0;
  }
  const parsed = parseInitFlags(args);
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const f = parsed;
  mkdirSync(f.dir, { recursive: true });

  const configPath = join(f.dir, "agent.yaml");
  let backup: { backupDir: string; moved: string[] } | null = null;
  if (existsSync(configPath)) {
    if (!f.force) {
      process.stderr.write(
        `agent config already exists at ${configPath}. Pass --force to move it and the cert/key into a timestamped backup and re-init.\n`,
      );
      return 1;
    }
    try {
      backup = backupAgentState(f.dir);
    } catch (err) {
      process.stderr.write(`agent init --force: backup failed: ${(err as Error).message}\n`);
      return 1;
    }
  }

  const requestedSans = resolveInitSans(f);
  const sans = initCertSans(f, requestedSans);
  const cert = await generateCert({
    dir: f.dir,
    commonName: f.host,
    hostnames: sans,
  });

  const token = auth.generateToken();
  const config: agentConfigMod.AgentConfig = {
    apiVersion: "llamactl/v1",
    kind: "AgentConfig",
    nodeName: f.nodeName,
    bindHost: f.bindHost,
    port: f.port,
    certPath: cert.certPath,
    keyPath: cert.keyPath,
    tokenHash: token.hash,
    fingerprint: cert.fingerprint,
    advertisedHost: f.host,
  };
  agentConfigMod.saveAgentConfig(config, configPath);

  const bindWarn = initBindWarning(f.host, f.bindHost, f.bindExplicit);
  if (bindWarn !== null) process.stderr.write(bindWarn);

  if (backup !== null) {
    process.stderr.write(
      `agent init: backed up ${backup.moved.join(", ")} to ${backup.backupDir}. The token and cert fingerprint changed: restart the agent and re-add this node on the control plane with 'llamactl node add ${f.nodeName} --bootstrap <blob> --force'.\n`,
    );
  }

  const url = `https://${f.host}:${String(f.port)}`;
  const bootstrap = agentConfigMod.encodeBootstrap({
    url,
    fingerprint: cert.fingerprint,
    token: token.token,
    certificate: cert.certPem,
  });

  if (f.json) {
    // Single-line JSON so the install-agent.sh flow can capture stdout
    // with `$()` and shell-extract `blob` via sed without needing jq
    // on the target host. All side-effect logging goes to stderr.
    process.stderr.write(
      [
        `wrote ${configPath}`,
        `cert   ${cert.certPath}`,
        `key    ${cert.keyPath}`,
        `bind   ${f.bindHost}:${String(f.port)}`,
        `sans   ${sans.join(",")}`,
        `fp     ${cert.fingerprint}`,
      ].join("\n") + "\n",
    );
    const record = {
      configPath,
      nodeName: f.nodeName,
      bindHost: f.bindHost,
      port: f.port,
      fingerprint: cert.fingerprint,
      blob: bootstrap,
    };
    process.stdout.write(`${JSON.stringify(record)}\n`);
    return 0;
  }

  process.stdout.write(
    [
      `wrote ${configPath}`,
      `cert   ${cert.certPath}`,
      `key    ${cert.keyPath}`,
      `bind   ${f.bindHost}:${String(f.port)}`,
      `sans   ${sans.join(",")}`,
      `fp     ${cert.fingerprint}`,
      ``,
      `On the control plane, run:`,
      ``,
      `  llamactl node add ${f.nodeName} --bootstrap ${bootstrap}${backup !== null ? " --force" : ""}`,
      ``,
    ].join("\n"),
  );
  return 0;
}

interface RotateTokenFlags {
  dir: string;
  host: string;
  hostExplicit: boolean;
  tokenOut?: string;
  name?: string;
  graceSeconds?: number;
  json: boolean;
}

function recordedHost(f: { host: string; hostExplicit: boolean }): { advertisedHost?: string } {
  if (!f.hostExplicit) return {};
  return { advertisedHost: f.host };
}

const GRACE_UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
const MAX_GRACE_SECONDS = 365 * 86400;

/** Parse a --grace duration (a positive span up to 365d, unit suffix optional). */
function parseGraceSeconds(v: string): number | { error: string } {
  const refusal = (): { error: string } => ({
    error: `agent rotate-token: --grace must be a positive duration up to 365d, like 30m, 12h or 7d: ${v}`,
  });
  const match = /^(\d+)([smhd]?)$/.exec(v);
  if (match === null) return refusal();
  const digits = match[1];
  const unit = match[2];
  if (digits === undefined) return refusal();
  const count = Number.parseInt(digits, 10);
  if (!Number.isSafeInteger(count)) return refusal();
  const multiplier = unit === undefined || unit === "" ? 1 : (GRACE_UNIT_SECONDS[unit] ?? 1);
  const seconds = count * multiplier;
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > MAX_GRACE_SECONDS) {
    return refusal();
  }
  return seconds;
}

function assignRotateTokenValueFlag(flags: RotateTokenFlags, k: string, v: string): string | null {
  switch (k) {
    case "--dir":
      flags.dir = v;
      return null;
    case "--name":
      if (!agentConfigMod.BEARER_TOKEN_NAME.test(v))
        return "agent rotate-token: --name requires a named bearer; omit it to rotate the primary";
      flags.name = v;
      return null;
    case "--host":
      if (v.trim() === "")
        return "agent rotate-token: --host requires a host; omit --host to keep the recorded advertised host";
      flags.host = v;
      flags.hostExplicit = true;
      return null;
    case "--token-out":
      if (v === "") return "agent rotate-token: --token-out requires a path";
      flags.tokenOut = v;
      return null;
    case "--grace": {
      const grace = parseGraceSeconds(v);
      if (typeof grace === "object") return grace.error;
      flags.graceSeconds = grace;
      return null;
    }
    default:
      return `agent rotate-token: unknown flag ${k}`;
  }
}

function parseRotateTokenFlags(args: string[]): RotateTokenFlags | { error: string } {
  const flags: RotateTokenFlags = {
    dir: agentConfigMod.defaultAgentDir(),
    host: "127.0.0.1",
    hostExplicit: false,
    json: false,
  };
  for (const arg of args) {
    if (arg === "--json") {
      flags.json = true;
      continue;
    }
    const [k, v] = splitFlag(arg);
    if (v === undefined) return { error: `agent rotate-token: flag must be --key=value: ${arg}` };
    const err = assignRotateTokenValueFlag(flags, k, v);
    if (err !== null) return { error: err };
  }
  return flags;
}

/**
 * Write the rotated token to --token-out before the new tokenHash is
 * persisted, so a failed write leaves agent.yaml on the previous token.
 */
function writeRotatedTokenOut(out: string, token: string): boolean {
  try {
    writeTokenFile(out, token);
    return true;
  } catch (err) {
    process.stderr.write(
      `agent rotate-token: failed to write token to ${out}: ${(err as Error).message}. Nothing was rotated; agent.yaml still holds the previous tokenHash.\n`,
    );
    return false;
  }
}

function refuseGraceRotation(configPath: string, reason: string): 1 {
  process.stderr.write(
    `agent rotate-token: ${configPath} has an invalid bearerTokens block (${reason}); fix it first. Nothing was rotated.\n`,
  );
  return 1;
}

interface GraceRotation {
  name: string;
  expiresAt: string;
  bearerTokens: agentConfigMod.AgentBearerTokens;
}

/**
 * Record the previous bearer under an expiring 'rotated-<epoch-ms>'
 * entry so it keeps authenticating for the grace window, and validate the
 * resulting block before anything is written. Refuses (exit 1 on stderr)
 * when the existing or the combined block is invalid, so a rotation that
 * cannot record the old hash rotates nothing.
 */
function prepareGraceRotation(
  configPath: string,
  existing: agentConfigMod.AgentConfig,
  graceSeconds: number,
  previous: { tokenHash: string; expiresAt?: string | undefined },
): GraceRotation | 1 {
  let entries: agentConfigMod.AgentBearerTokens = [];
  if (existing.bearerTokens !== undefined) {
    const parsed = agentConfigMod.AgentBearerTokensSchema.safeParse(existing.bearerTokens);
    if (!parsed.success) {
      return refuseGraceRotation(configPath, parsed.error.issues[0]?.message ?? "invalid");
    }
    entries = parsed.data;
  }
  const nowMs = Date.now();
  const name = `rotated-${String(nowMs)}`;
  const graceEnds = nowMs + graceSeconds * 1000;
  const expiresAt = new Date(
    Math.min(
      graceEnds,
      previous.expiresAt === undefined ? Infinity : Date.parse(previous.expiresAt),
    ),
  ).toISOString();
  const entry: agentConfigMod.AgentBearerToken = {
    name,
    tokenHash: previous.tokenHash,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt,
  };
  const combined = agentConfigMod.AgentBearerTokensSchema.safeParse([...entries, entry]);
  if (!combined.success) {
    return refuseGraceRotation(configPath, combined.error.issues[0]?.message ?? "invalid");
  }
  return { name, expiresAt, bearerTokens: combined.data };
}

function prepareRotation(
  existing: agentConfigMod.AgentConfig,
  name: string | undefined,
  hash: string,
  configPath: string,
):
  | {
      config: agentConfigMod.AgentConfig;
      previous: { tokenHash: string; expiresAt?: string | undefined };
    }
  | 1 {
  if (name === undefined) return { config: { ...existing, tokenHash: hash }, previous: existing };
  const parsed = agentConfigMod.AgentBearerTokensSchema.safeParse(existing.bearerTokens ?? []);
  if (!parsed.success)
    return refuseGraceRotation(configPath, parsed.error.issues[0]?.message ?? "invalid");
  const previous = parsed.data.find((entry) => entry.name === name);
  if (previous === undefined) {
    process.stderr.write(`agent rotate-token: no token named ${name}\n`);
    return 1;
  }
  if (
    previous.tokenHash === existing.tokenHash ||
    (previous.expiresAt !== undefined && Date.parse(previous.expiresAt) <= Date.now())
  ) {
    process.stderr.write(
      `agent rotate-token: ${name} is expired or shares the primary credential\n`,
    );
    return 1;
  }
  const bearerTokens = parsed.data.map((entry) =>
    entry === previous ? { ...entry, createdAt: new Date().toISOString(), tokenHash: hash } : entry,
  );
  return { config: { ...existing, bearerTokens }, previous };
}

interface RotateReport {
  configPath: string;
  name: string | undefined;
  existing: agentConfigMod.AgentConfig;
  bootstrap: string;
  tokenOut: string | undefined;
  grace: GraceRotation | undefined;
}

function rotateTokenNote(grace: GraceRotation | undefined): string {
  return grace === undefined
    ? "warning: the previous token no longer authenticates; update every client that holds it (kubeconfig, local consumers; see 'llamactl agent token list')"
    : `note: the previous token keeps authenticating until ${grace.expiresAt} as named token ${grace.name}; update every client that holds it before then (revoke early with 'llamactl agent token revoke ${grace.name}')`;
}

function rotateSummaryLines(report: RotateReport): string[] {
  return [
    `rotated ${report.name ?? "tokenHash"} in ${report.configPath}`,
    `cert   ${report.existing.certPath} (unchanged)`,
    `fp     ${report.existing.fingerprint} (unchanged)`,
    `bind   ${report.existing.bindHost}:${String(report.existing.port)}`,
    rotateTokenNote(report.grace),
    ...(report.tokenOut !== undefined ? [`token  ${report.tokenOut} (0600)`] : []),
  ];
}

function reportRotateJson(report: RotateReport): void {
  process.stderr.write(`${rotateSummaryLines(report).join("\n")}\n`);
  const record = {
    configPath: report.configPath,
    nodeName: report.existing.nodeName,
    bindHost: report.existing.bindHost,
    port: report.existing.port,
    fingerprint: report.existing.fingerprint,
    blob: report.bootstrap,
    ...(report.tokenOut !== undefined ? { tokenOut: report.tokenOut } : {}),
    ...(report.grace !== undefined
      ? { grace: { name: report.grace.name, expiresAt: report.grace.expiresAt } }
      : {}),
  };
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function reportRotateHuman(report: RotateReport): void {
  const lines = [
    ...rotateSummaryLines(report),
    ``,
    ...(report.name === undefined
      ? [
          "Restart the agent so it loads the new tokenHash, then update the kubeconfig:",
          "",
          "  pkill -f 'agent serve' && llamactl agent serve &",
        ]
      : ["The named token applies on the next request. To update a kubeconfig using it:"]),
    `  llamactl node add ${String(report.existing.nodeName)} --bootstrap ${report.bootstrap} --force`,
    ``,
  ];
  process.stdout.write(lines.join("\n"));
}

/**
 * Rotate the bearer token without touching the TLS cert/key. Cheap
 * recovery path when the kubeconfig token has drifted from agent.yaml's
 * tokenHash but the cert pin is still valid.
 */
// eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
export async function runRotateToken(args: string[]): Promise<number> {
  if (args.some(isHelpFlag)) {
    process.stdout.write(ROTATE_TOKEN_USAGE);
    return 0;
  }
  const parsed = parseRotateTokenFlags(args);
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const f = parsed;
  const configPath = join(f.dir, "agent.yaml");
  if (!existsSync(configPath)) {
    process.stderr.write(
      `agent rotate-token: ${configPath} not found. Run 'llamactl agent init' first.\n`,
    );
    return 1;
  }

  const existing = agentConfigMod.loadAgentConfig(configPath);
  let certPem: string;
  try {
    certPem = readFileSync(existing.certPath, "utf8");
  } catch (err) {
    process.stderr.write(
      `agent rotate-token: failed to read cert at ${existing.certPath}: ${(err as Error).message}\n`,
    );
    return 1;
  }

  const token = auth.generateToken();

  const rotation = prepareRotation(existing, f.name, token.hash, configPath);
  if (rotation === 1) return 1;

  const grace =
    f.graceSeconds !== undefined
      ? prepareGraceRotation(configPath, rotation.config, f.graceSeconds, rotation.previous)
      : undefined;
  if (grace === 1) return 1;

  if (f.tokenOut !== undefined && !writeRotatedTokenOut(f.tokenOut, token.token)) return 1;

  const updated: agentConfigMod.AgentConfig = {
    ...rotation.config,
    ...(grace !== undefined ? { bearerTokens: grace.bearerTokens } : {}),
    ...recordedHost(f),
  };
  agentConfigMod.saveAgentConfig(updated, configPath);

  const url = `https://${f.host}:${String(existing.port)}`;
  const bootstrap = agentConfigMod.encodeBootstrap({
    url,
    fingerprint: existing.fingerprint,
    token: token.token,
    certificate: certPem,
  });

  const report: RotateReport = {
    configPath,
    name: f.name,
    existing,
    bootstrap,
    tokenOut: f.tokenOut,
    grace,
  };
  if (f.json) reportRotateJson(report);
  else reportRotateHuman(report);
  return 0;
}

interface SetTokenFlags {
  dir: string;
  hash?: string;
  tokenFile?: string;
}

function parseSetTokenFlags(args: string[]): SetTokenFlags | { error: string } {
  const flags: SetTokenFlags = { dir: agentConfigMod.defaultAgentDir() };
  for (const arg of args) {
    const [k, v] = splitFlag(arg);
    if (v === undefined) return { error: `agent set-token: flag must be --key=value: ${arg}` };
    switch (k) {
      case "--dir":
        flags.dir = v;
        break;
      case "--hash":
        flags.hash = v;
        break;
      case "--token-file":
        flags.tokenFile = v;
        break;
      default:
        return { error: `agent set-token: unknown flag ${k}` };
    }
  }
  return flags;
}

/** Turn --hash / --token-file into the tokenHash, never echoing the token. */
function resolveSetTokenHash(f: SetTokenFlags): string | { error: string } {
  if (f.hash !== undefined) {
    const hash = f.hash.trim();
    if (!/^[0-9a-fA-F]{64}$/.test(hash)) return { error: "--hash must be 64 hex characters" };
    return hash.toLowerCase();
  }
  const tokenFile = String(f.tokenFile);
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch (err) {
    return { error: `failed to read ${tokenFile}: ${(err as Error).message}` };
  }
  if (token === "") return { error: `token file is empty: ${tokenFile}` };
  return auth.hashToken(token);
}

/**
 * Put the previous agent.yaml bytes at `bak` via an exclusively created
 * 0600 tmp in the same dir + a rename, so a symlink planted at `bak` is
 * replaced rather than written through, and the secrets it copies are
 * never readable under the umask between creation and chmod.
 */
function writeBackup(bak: string, raw: Buffer): void {
  const tmp = `${bak}.tmp-${String(process.pid)}-${Math.random().toString(36).slice(2)}`;
  try {
    writeFileSync(tmp, raw, { mode: 0o600, flag: "wx" });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // best-effort
    }
    renameSync(tmp, bak);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // the rename may have consumed it
    }
    throw err;
  }
}

/**
 * Adopt an externally issued token (e.g. a central's cluster token) as
 * agent.yaml's tokenHash instead of hand-editing the file. The token
 * itself is never printed, only its hash lands on disk.
 */
export function runSetToken(args: string[]): number {
  if (args.some(isHelpFlag)) {
    process.stdout.write(SET_TOKEN_USAGE);
    return 0;
  }
  const parsed = parseSetTokenFlags(args);
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const f = parsed;
  if ((f.hash === undefined) === (f.tokenFile === undefined)) {
    process.stderr.write("agent set-token: exactly one of --hash or --token-file is required\n");
    return 1;
  }
  const resolved = resolveSetTokenHash(f);
  if (typeof resolved === "object") {
    process.stderr.write(`agent set-token: ${resolved.error}\n`);
    return 1;
  }
  const tokenHash = resolved;

  const configPath = join(f.dir, "agent.yaml");
  if (!existsSync(configPath)) {
    process.stderr.write(
      `agent set-token: ${configPath} not found. Run 'llamactl agent init' first.\n`,
    );
    return 1;
  }
  const raw = readFileSync(configPath);
  let existing: agentConfigMod.AgentConfig;
  try {
    existing = agentConfigMod.loadAgentConfig(configPath);
  } catch (err) {
    process.stderr.write(`agent set-token: ${(err as Error).message}\n`);
    return 1;
  }

  if (existing.tokenHash === tokenHash) {
    process.stdout.write(`tokenHash in ${configPath} is already this value; nothing changed\n`);
    return 0;
  }

  const bak = `${configPath}.bak`;
  writeBackup(bak, raw);
  agentConfigMod.saveAgentConfig({ ...existing, tokenHash }, configPath);

  process.stdout.write(
    [
      `set tokenHash in ${configPath}`,
      `backup ${bak}`,
      ``,
      `Clients still holding the previous token now get 401.`,
      ``,
      `Restart the agent so it loads the new tokenHash:`,
      ``,
      `  pkill -f 'agent serve' && llamactl agent serve &`,
      ``,
    ].join("\n"),
  );
  return 0;
}

interface RotateCertFlags {
  dir: string;
  host: string;
  hostExplicit: boolean;
  sans: string[];
  tokenFile?: string;
  json: boolean;
  loopbackSan: boolean; // add loopback SANs when agent.yaml's bindHost covers them
}

function parseRotateCertFlags(args: string[]): RotateCertFlags | { error: string } {
  const flags: RotateCertFlags = {
    dir: agentConfigMod.defaultAgentDir(),
    host: "127.0.0.1",
    hostExplicit: false,
    sans: [],
    json: false,
    loopbackSan: true,
  };
  for (const arg of args) {
    if (arg === "--json") {
      flags.json = true;
      continue;
    }
    if (arg === "--no-loopback-san") {
      flags.loopbackSan = false;
      continue;
    }
    const [k, v] = splitFlag(arg);
    if (v === undefined) return { error: `agent rotate-cert: flag must be --key=value: ${arg}` };
    switch (k) {
      case "--dir":
        flags.dir = v;
        break;
      case "--host":
        if (v.trim() === "")
          return {
            error:
              "agent rotate-cert: --host requires a host; omit --host to keep the recorded advertised host",
          };
        flags.host = v;
        flags.hostExplicit = true;
        break;
      case "--san":
        flags.sans.push(
          ...v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        );
        break;
      case "--token-file":
        flags.tokenFile = v;
        break;
      default:
        return { error: `agent rotate-cert: unknown flag ${k}` };
    }
  }
  return flags;
}

/**
 * Read and verify --token-file against agent.yaml's tokenHash. A blob
 * needs the plaintext token (agent.yaml stores only the hash), and the
 * check runs before any write so a wrong token touches nothing.
 * Returns null when no --token-file was given.
 */
function readRotateCertToken(
  tokenFile: string | undefined,
  tokenHash: string,
  configPath: string,
): string | null | 1 {
  if (tokenFile === undefined) return null;
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch (err) {
    process.stderr.write(
      `agent rotate-cert: failed to read --token-file ${tokenFile}: ${(err as Error).message}\n`,
    );
    return 1;
  }
  if (token === "") {
    process.stderr.write(`agent rotate-cert: token file ${tokenFile} is empty.\n`);
    return 1;
  }
  if (!auth.bearerHashMatches(token, tokenHash)) {
    process.stderr.write(
      `agent rotate-cert: token from ${tokenFile} does not match tokenHash in ${configPath}. Nothing written.\n`,
    );
    return 1;
  }
  return token;
}

/**
 * Rotate the TLS cert/key without touching the bearer token. Cheap
 * counterpart to rotate-token: use it when the cert needs new SANs
 * (e.g. a LAN IP) but the kubeconfig token is still valid.
 */
export async function runRotateCert(args: string[]): Promise<number> {
  if (args.some(isHelpFlag)) {
    process.stdout.write(ROTATE_CERT_USAGE);
    return 0;
  }
  const parsed = parseRotateCertFlags(args);
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const f = parsed;
  const configPath = join(f.dir, "agent.yaml");
  if (!existsSync(configPath)) {
    process.stderr.write(
      `agent rotate-cert: ${configPath} not found. Run 'llamactl agent init' first.\n`,
    );
    return 1;
  }

  const existing = agentConfigMod.loadAgentConfig(configPath);
  const token = readRotateCertToken(f.tokenFile, existing.tokenHash, configPath);
  if (token === 1) return 1;

  const requestedSans = f.sans.length > 0 ? dedupe(f.sans) : dedupe([f.host, existing.bindHost]);
  // #217: a wildcard or loopback bind still serves https://127.0.0.1, so keep
  // the loopback SANs that agent init adds unless --no-loopback-san is passed.
  const sans =
    f.loopbackSan && bindCoversLoopback(existing.bindHost)
      ? dedupe([...requestedSans, ...LOOPBACK_SANS])
      : requestedSans;

  // generateSelfSignedCert writes agent.key/agent.crt directly into its
  // dir, so stage first and rename into place only after success.
  const staging = mkdtempSync(join(f.dir, ".rotate-cert-"));
  try {
    const cert = await tls.generateSelfSignedCert({
      dir: staging,
      commonName: f.host,
      hostnames: sans,
    });
    renameSync(cert.keyPath, existing.keyPath);
    renameSync(cert.certPath, existing.certPath);
    agentConfigMod.saveAgentConfig(
      {
        ...existing,
        fingerprint: cert.fingerprint,
        ...recordedHost(f),
      },
      configPath,
    );

    const blob =
      token === null
        ? null
        : agentConfigMod.encodeBootstrap({
            url: `https://${f.host}:${String(existing.port)}`,
            fingerprint: cert.fingerprint,
            token,
            certificate: cert.certPem,
          });

    if (f.json) {
      process.stderr.write(
        [
          `rotated cert in ${configPath}`,
          `key    ${existing.keyPath}`,
          `was    ${existing.fingerprint}`,
          `now    ${cert.fingerprint}`,
          `sans   ${sans.join(",")}`,
          `tokenHash unchanged`,
        ].join("\n") + "\n",
      );
      const record = {
        configPath,
        nodeName: existing.nodeName,
        bindHost: existing.bindHost,
        port: existing.port,
        fingerprint: cert.fingerprint,
        previousFingerprint: existing.fingerprint,
        sans,
        blob,
      };
      process.stdout.write(`${JSON.stringify(record)}\n`);
      return 0;
    }

    const lines = [
      `rotated cert in ${configPath}`,
      `cert   ${existing.certPath}`,
      `was    ${existing.fingerprint}`,
      `now    ${cert.fingerprint}`,
      `sans   ${sans.join(",")}`,
      `tokenHash unchanged`,
      ``,
      `Restart the agent so it loads the new cert (the cert is read only at startup).`,
      ``,
    ];
    if (blob !== null) {
      lines.push(
        `On the control plane, re-pin the new cert with:`,
        ``,
        `  llamactl node add ${String(existing.nodeName)} --bootstrap ${blob} --force`,
        ``,
      );
    } else {
      lines.push(
        `The control plane still pins the old cert. To emit a bootstrap blob,`,
        `re-run with --token-file=<file holding the current token>, or run`,
        `'llamactl agent rotate-token' to get a fresh blob.`,
        ``,
      );
    }
    process.stdout.write(lines.join("\n"));
    return 0;
  } catch (err) {
    process.stderr.write(`agent rotate-cert: ${(err as Error).message}\n`);
    return 1;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export interface ServeFlags {
  dir: string;
  bindHost?: string;
  port?: number;
  noAuth?: boolean;
  dialCentral?: string;
  centralBearer?: string;
  centralBearerFile?: string;
  centralBearerRef?: string;
  tunnelNodeName?: string;
  tunnelCentral?: boolean;
  tunnelBearer?: string;
  tunnelBearerFile?: string;
  tunnelBearerRef?: string;
  tunnelJournal?: string;
  fleetJournal?: string;
  runtimeRole?: string;
  memoryBudgetBytes?: number;
}

export function parseServeFlags(args: string[]): ServeFlags | { error: string } {
  const flags: ServeFlags = { dir: agentConfigMod.defaultAgentDir() };
  for (const arg of args) {
    if (arg === "--no-auth") {
      flags.noAuth = true;
      continue;
    }
    const [k, v] = splitFlag(arg);
    if (v === undefined) return { error: `agent serve: flag must be --key=value: ${arg}` };
    let identityError: { error: string } | undefined;
    switch (k) {
      case "--dir":
        flags.dir = v;
        break;
      case "--bind":
        flags.bindHost = v;
        break;
      case "--host":
        flags.bindHost = v;
        break;
      case "--port": {
        const n = Number.parseInt(v, 10);
        if (!Number.isFinite(n)) return { error: `agent serve: invalid --port: ${v}` };
        flags.port = n;
        break;
      }
      case "--dial-central":
        flags.dialCentral = v;
        break;
      case "--central-bearer":
        flags.centralBearer = v;
        break;
      case "--central-bearer-file":
        flags.centralBearerFile = v;
        break;
      case "--central-bearer-ref":
        flags.centralBearerRef = v;
        break;
      case "--tunnel-node-name":
        flags.tunnelNodeName = v;
        break;
      case "--tunnel-central":
        flags.tunnelCentral = v === "true";
        break;
      case "--tunnel-bearer":
        flags.tunnelBearer = v;
        break;
      case "--tunnel-bearer-file":
        flags.tunnelBearerFile = v;
        break;
      case "--tunnel-bearer-ref":
        flags.tunnelBearerRef = v;
        break;
      case "--tunnel-journal":
        flags.tunnelJournal = v;
        break;
      case "--fleet-journal":
        flags.fleetJournal = v;
        break;
      case "--runtime-role":
      case "--memory-budget-bytes":
        identityError = applyRuntimeIdentityFlag(flags, k, v);
        break;
      default:
        return { error: `agent serve: unknown flag ${k}` };
    }
    if (identityError !== undefined) return identityError;
  }
  return checkServeBearerRefs(flags) ?? flags;
}

// #289: reject a malformed --*-bearer-ref while parsing, before any
// resolver (and so the `security` binary) is reached.
function checkServeBearerRefs(flags: ServeFlags): { error: string } | undefined {
  for (const [ref, refLabel, fileLabel] of [
    [flags.centralBearerRef, "--central-bearer-ref", "--central-bearer-file"],
    [flags.tunnelBearerRef, "--tunnel-bearer-ref", "--tunnel-bearer-file"],
  ] as const) {
    if (ref === undefined) continue;
    const err = bearerRefError(ref, refLabel, fileLabel);
    if (err !== undefined) return { error: `agent serve: ${err}` };
  }
  return undefined;
}

// #367: validate and record --runtime-role / --memory-budget-bytes.
function applyRuntimeIdentityFlag(
  flags: ServeFlags,
  key: "--runtime-role" | "--memory-budget-bytes",
  value: string,
): { error: string } | undefined {
  if (key === "--runtime-role") {
    if (!RUNTIME_ROLE_RE.test(value)) {
      return { error: `agent serve: invalid --runtime-role: ${value} ${ROLE_HINT}` };
    }
    flags.runtimeRole = value;
    return undefined;
  }
  const result = parseBudgetBytes(value);
  if (typeof result === "object") {
    return { error: `agent serve: invalid --memory-budget-bytes: ${value} ${BUDGET_HINT}` };
  }
  flags.memoryBudgetBytes = result;
  return undefined;
}

export interface ServeWiring {
  dialUrl: string | undefined;
  dialBearer: string | undefined;
  tunnelCentralOn: boolean;
  tunnelCentralBearer: string | undefined;
}

interface ResolvedBearerSide {
  bearer: string | undefined;
  // True when the plain env var was the winning source (deprecated).
  fromPlainEnv: boolean;
}

function fileBearer(path: string, label: string): ResolvedBearerSide | { error: string } {
  const read = readBearerFile(path, label);
  if ("error" in read) return read;
  return { bearer: read.bearer, fromPlainEnv: false };
}

// #289: only keychain refs are accepted as bearer references. An env:/$
// ref would put the token back into the process env this function scrubs,
// and a file: ref would bypass the 0600 check readBearerFile applies.
function bearerRefError(ref: string, refLabel: string, fileLabel: string): string | undefined {
  const problem = keychainBearerRefProblem(ref);
  if (problem === null) return undefined;
  if (problem === "shape") return keychainRefShapeError(refLabel);
  return `${refLabel}: only keychain:<service>/<account> refs are supported; for a file use ${fileLabel}=<abs path> (0600)`;
}

interface BearerSideSources {
  literal: string | undefined;
  file: string | undefined;
  ref: string | undefined;
  literalLabel: string;
  fileLabel: string;
  refLabel: string;
  enabled: boolean;
  envFileVar: string;
  envVar: string;
  dir: string;
  defaultFileName: string;
  env: NodeJS.ProcessEnv;
  /** Built on demand so a run without a ref never touches `security`. */
  secretResolver: () => SecretResolver;
}

function bearerSourceConflict(sources: BearerSideSources): string | undefined {
  const set: string[] = [];
  if (sources.literal !== undefined) set.push(sources.literalLabel);
  if (sources.file !== undefined) set.push(sources.fileLabel);
  if (sources.ref !== undefined) set.push(sources.refLabel);
  const [a, b] = set;
  if (a === undefined || b === undefined) return undefined;
  return `${a} and ${b} must not be combined; pick one source for the bearer`;
}

// Errors name the flag, the service and the account only — resolveSecret's
// own messages are redaction-safe and the resolved value is never shown.
function keychainBearer(
  ref: string,
  refLabel: string,
  fileLabel: string,
  secretResolver: () => SecretResolver,
): ResolvedBearerSide | { error: string } {
  const refError = bearerRefError(ref, refLabel, fileLabel);
  if (refError !== undefined) return { error: refError };
  const trimmed = ref.trim();
  let bearer: string;
  try {
    bearer = secretResolver().resolve(trimmed);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { error: `${refLabel}: ${reason}` };
  }
  if (bearer === "") {
    return { error: `${refLabel}: keychain ref resolved to an empty value` };
  }
  return { bearer, fromPlainEnv: false };
}

// #289: per-side bearer resolution. Exactly one explicit source
// (literal flag, --*-bearer-file, --*-bearer-ref) > (when the side is
// enabled) a *_FILE env var pointing at a 0600 file > the default file
// <dir>/tunnel-bearer|tunnel-central-bearer when present (0600 required) >
// the plain env var, so launchd/systemd units never need to embed the
// token. A source that exists but is rejected (bad mode, non-keychain ref)
// is an error, never a fall-through. Only the winning source is read.
function resolveBearerSide(sources: BearerSideSources): ResolvedBearerSide | { error: string } {
  const conflict = bearerSourceConflict(sources);
  if (conflict !== undefined) return { error: conflict };
  if (sources.literal !== undefined) return { bearer: sources.literal, fromPlainEnv: false };
  if (sources.file !== undefined) return fileBearer(sources.file, sources.fileLabel);
  if (sources.ref !== undefined) {
    return keychainBearer(sources.ref, sources.refLabel, sources.fileLabel, sources.secretResolver);
  }
  if (sources.enabled) {
    const envFile = sources.env[sources.envFileVar];
    if (envFile !== undefined && envFile !== "") return fileBearer(envFile, sources.envFileVar);
    const defaultPath = join(sources.dir, sources.defaultFileName);
    if (existsSync(defaultPath)) {
      return fileBearer(defaultPath, "agent dir default bearer");
    }
  }
  const plain = sources.env[sources.envVar];
  const hasPlain = plain !== undefined && plain !== "";
  return { bearer: hasPlain ? plain : undefined, fromPlainEnv: hasPlain };
}

/** Injection surface for #289: tests drive the keychain without `security`. */
export interface ServeBearerDeps {
  secretResolver?: SecretResolver;
}

export function resolveServeBearers(
  parsed: ServeFlags,
  env: NodeJS.ProcessEnv,
  warn?: (msg: string) => void,
  deps: ServeBearerDeps = {},
): { dialBearer: string | undefined; tunnelCentralBearer: string | undefined } | { error: string } {
  const dialEnabled = parsed.dialCentral !== undefined;
  const centralEnabled = parsed.tunnelCentral === true;
  // Built lazily: a run with no --*-bearer-ref must never construct a
  // resolver, so nothing here can reach for the `security` binary.
  let secretResolver: SecretResolver | undefined;
  const makeSecretResolver = (): SecretResolver =>
    (secretResolver ??= deps.secretResolver ?? createSecretResolver({ env }));
  // #289 step 4: once resolved, scrub both plain bearer vars from the env we
  // were handed (success or error) so llama-server children, spawned later
  // without an env option (packages/core/src/server.ts), never inherit the
  // token regardless of which side wired up. The *_FILE path vars are left
  // alone; nothing else in src reads these vars from process.env after
  // validation.
  try {
    const dial = resolveBearerSide({
      literal: parsed.centralBearer,
      file: parsed.centralBearerFile,
      ref: parsed.centralBearerRef,
      literalLabel: "--central-bearer",
      fileLabel: "--central-bearer-file",
      refLabel: "--central-bearer-ref",
      enabled: dialEnabled,
      envFileVar: "LLAMACTL_TUNNEL_BEARER_FILE",
      envVar: "LLAMACTL_TUNNEL_BEARER",
      dir: parsed.dir,
      defaultFileName: DEFAULT_DIAL_BEARER_FILE,
      env,
      secretResolver: makeSecretResolver,
    });
    if ("error" in dial) return dial;
    const central = resolveBearerSide({
      literal: parsed.tunnelBearer,
      file: parsed.tunnelBearerFile,
      ref: parsed.tunnelBearerRef,
      literalLabel: "--tunnel-bearer",
      fileLabel: "--tunnel-bearer-file",
      refLabel: "--tunnel-bearer-ref",
      enabled: centralEnabled,
      envFileVar: "LLAMACTL_TUNNEL_CENTRAL_BEARER_FILE",
      envVar: "LLAMACTL_TUNNEL_CENTRAL_BEARER",
      dir: parsed.dir,
      defaultFileName: DEFAULT_CENTRAL_BEARER_FILE,
      env,
      secretResolver: makeSecretResolver,
    });
    if ("error" in central) return central;
    // A disabled side's bearer is never wired, so warning about its plain
    // env var would be noise (the operator asked for no such tunnel side).
    if (warn !== undefined) {
      if (dialEnabled && dial.fromPlainEnv) {
        warn(
          `warning: LLAMACTL_TUNNEL_BEARER is deprecated as a tunnel bearer source; put the token in ${join(parsed.dir, DEFAULT_DIAL_BEARER_FILE)} (chmod 600) or pass --central-bearer-file\n`,
        );
      }
      if (centralEnabled && central.fromPlainEnv) {
        warn(
          `warning: LLAMACTL_TUNNEL_CENTRAL_BEARER is deprecated as a tunnel bearer source; put the token in ${join(parsed.dir, DEFAULT_CENTRAL_BEARER_FILE)} (chmod 600) or pass --tunnel-bearer-file\n`,
        );
      }
    }
    return { dialBearer: dial.bearer, tunnelCentralBearer: central.bearer };
  } finally {
    delete env["LLAMACTL_TUNNEL_BEARER"];
    delete env["LLAMACTL_TUNNEL_CENTRAL_BEARER"];
  }
}

// --dial-central / --central-bearer must travel together. The
// bearer can also come from a 0600 file (--central-bearer-file or
// LLAMACTL_TUNNEL_BEARER_FILE), a keychain ref (--central-bearer-ref) or
// LLAMACTL_TUNNEL_BEARER so neither the CLI line nor the unit file needs
// to embed secrets. Either both are present (and we wire tunnelDial
// below) or neither is.
function checkDialFlags(
  parsed: ServeFlags,
  dialUrl: string | undefined,
  dialBearer: string | undefined,
): string | null {
  if (dialUrl || parsed.centralBearer || parsed.centralBearerFile || parsed.centralBearerRef) {
    if (!dialUrl || !dialBearer) {
      return (
        "--dial-central and --central-bearer must be provided together (or supply the bearer " +
        `via --central-bearer-file, --central-bearer-ref, LLAMACTL_TUNNEL_BEARER_FILE, ${join(parsed.dir, DEFAULT_DIAL_BEARER_FILE)} or LLAMACTL_TUNNEL_BEARER)\n`
      );
    }
  }
  return null;
}

function checkNoAuthBind(parsed: ServeFlags): string | null {
  if (!parsed.noAuth) return null;
  const bindHost = parsed.bindHost ?? "127.0.0.1";
  if (bindHost !== "127.0.0.1" && bindHost !== "localhost") {
    return `agent serve: --no-auth is restricted to 127.0.0.1 or localhost binds; got ${bindHost}\n`;
  }
  return null;
}

// --tunnel-central=true mounts /tunnel (WS) + /tunnel-relay on this
// agent so NAT'd dialing nodes can reach its tRPC router. The bearer
// is a distinct credential from tokenHash and from LLAMACTL_TUNNEL_BEARER
// (that env is the dial-side secret). Bearer-without-central is a
// warning, not a failure — the bearer is harmless when unused.
function checkTunnelCentral(
  parsed: ServeFlags,
  tunnelCentralOn: boolean,
  tunnelCentralBearer: string | undefined,
  warn: (msg: string) => void,
): string | null {
  if (tunnelCentralOn) {
    if (!tunnelCentralBearer) {
      return `--tunnel-central=true requires --tunnel-bearer, --tunnel-bearer-file or --tunnel-bearer-ref (or set LLAMACTL_TUNNEL_CENTRAL_BEARER / LLAMACTL_TUNNEL_CENTRAL_BEARER_FILE, or write ${join(parsed.dir, DEFAULT_CENTRAL_BEARER_FILE)})\n`;
    }
    return null;
  }
  // Combining two explicit sources is already an error upstream, so at
  // most one of these labels applies.
  for (const [value, label] of [
    [parsed.tunnelBearer, "--tunnel-bearer"],
    [parsed.tunnelBearerFile, "--tunnel-bearer-file"],
    [parsed.tunnelBearerRef, "--tunnel-bearer-ref"],
  ] as const) {
    if (value !== undefined) {
      warn(`warning: ${label} set without --tunnel-central=true; ignoring\n`);
    }
  }
  return null;
}

/** #289 test seam: env, warning sink and keychain resolver for serve wiring. */
export interface ServeWiringDeps extends ServeBearerDeps {
  env?: NodeJS.ProcessEnv;
  warn?: (msg: string) => void;
}

export function validateServeWiring(
  parsed: ServeFlags,
  deps: ServeWiringDeps = {},
): ServeWiring | { error: string } {
  const env = deps.env ?? process.env;
  const warn =
    deps.warn ??
    ((m: string): void => {
      process.stderr.write(m);
    });
  const scopeWarn = engineScopeConfigWarning(env);
  if (scopeWarn !== null) warn(scopeWarn);
  const bearers = resolveServeBearers(
    parsed,
    env,
    warn,
    deps.secretResolver === undefined ? {} : { secretResolver: deps.secretResolver },
  );
  if ("error" in bearers) return { error: `${bearers.error}\n` };

  const dialUrl = parsed.dialCentral;
  const dialBearer = bearers.dialBearer;
  const dialErr = checkDialFlags(parsed, dialUrl, dialBearer);
  if (dialErr) return { error: dialErr };

  const noAuthErr = checkNoAuthBind(parsed);
  if (noAuthErr) return { error: noAuthErr };

  const tunnelCentralOn = parsed.tunnelCentral === true;
  const tunnelCentralBearer = bearers.tunnelCentralBearer;
  const tunnelErr = checkTunnelCentral(parsed, tunnelCentralOn, tunnelCentralBearer, warn);
  if (tunnelErr) return { error: tunnelErr };

  return { dialUrl, dialBearer, tunnelCentralOn, tunnelCentralBearer };
}

/** Opt-in residency leases: only "1"/"true", matching LLAMACTL_DISABLE_MDNS. */
function residencyLeasesOptIn(env: Readonly<Record<string, string | undefined>>): boolean {
  return env["LLAMACTL_RESIDENCY_LEASES"] === "1" || env["LLAMACTL_RESIDENCY_LEASES"] === "true";
}

/**
 * #806 phase 3: engine scopes are on unless LLAMACTL_ENGINE_SCOPE=off;
 * LLAMACTL_ENGINE_SCOPE=require (#806 require mode) refuses the direct-spawn
 * fallback when a scope cannot be established.
 */
function engineScopeOptIn(env: Readonly<Record<string, string | undefined>>): boolean | "require" {
  const value = env["LLAMACTL_ENGINE_SCOPE"];
  if (value === "off") return false;
  return value === "require" ? "require" : true;
}

/** The engine-scope opt-in as a spreadable option; "off" omits the field. */
function engineScopeOption(env: Readonly<Record<string, string | undefined>>): {
  engineScope?: true | "require";
} {
  const optIn = engineScopeOptIn(env);
  return optIn === false ? {} : { engineScope: optIn };
}

/**
 * #806 require mode: a near-miss such as "required" silently drops require
 * mode, so this mirrors engineScopeOptIn's exact comparisons — no trim, no
 * case folding — and only reports what the opt-in quietly ignored.
 */
function engineScopeConfigWarning(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const value = env["LLAMACTL_ENGINE_SCOPE"];
  const quiet: readonly string[] = ["", "on", "off", "require"];
  if (value === undefined || quiet.includes(value)) return null;
  return `warning: LLAMACTL_ENGINE_SCOPE=${JSON.stringify(value)} is not "off", "on" or "require"; treating it as on, so a Linux engine launch that cannot establish a systemd scope falls back to a direct spawn inside the agent cgroup\n`;
}

/** #520: LLAMACTL_RESIDENCY_SESSION_IDLE_MS (milliseconds) as a spreadable option. */
function residencySessionIdleOption(env: Readonly<Record<string, string | undefined>>): {
  residencySessionIdleMs?: number;
} {
  const raw = env["LLAMACTL_RESIDENCY_SESSION_IDLE_MS"];
  if (raw === undefined) return {};
  const ms = parsePositiveInteger(raw);
  return ms === null ? {} : { residencySessionIdleMs: ms };
}

// #520: an idle timeout the agent will not honor is reported, not silently dropped
export function residencySessionConfigWarning(
  env: Readonly<Record<string, string | undefined>>,
  options: Pick<
    Parameters<typeof startAgentServer>[0],
    "residencyLeases" | "executionAdmission" | "residencySessionIdleMs"
  >,
  managed: boolean,
): string | null {
  const raw = env["LLAMACTL_RESIDENCY_SESSION_IDLE_MS"];
  if (raw === undefined) return null;
  if (!managed && !residencyLeasesEnabled(options)) {
    return "warning: LLAMACTL_RESIDENCY_SESSION_IDLE_MS is set but LLAMACTL_RESIDENCY_LEASES is off; no session registry is installed, so bound sessions do not block unloads\n";
  }
  if (options.residencySessionIdleMs === undefined) {
    return "warning: LLAMACTL_RESIDENCY_SESSION_IDLE_MS is not a positive integer of milliseconds; ignoring it, so no session registry is installed\n";
  }
  return null;
}

const CHAT_ADMISSION_DEFAULT_MAX_QUEUED = 16;

/**
 * #281 (DF-08): LLAMACTL_CHAT_ADMISSION_MAX_EXECUTIONS / MAX_QUEUED as a
 * spreadable chatCompletionsAdmission option. Off unless MAX_EXECUTIONS is a
 * valid positive integer; an invalid or absent MAX_QUEUED falls back to the
 * default. MAX_QUEUED is read only once MAX_EXECUTIONS is valid.
 */
function chatAdmissionOption(env: Readonly<Record<string, string | undefined>>): {
  chatCompletionsAdmission?: RequestAdmission;
} {
  const execRaw = env["LLAMACTL_CHAT_ADMISSION_MAX_EXECUTIONS"];
  if (execRaw === undefined) return {};
  const maxExecutions = parsePositiveInteger(execRaw);
  if (maxExecutions === null) return {};
  const queuedRaw = env["LLAMACTL_CHAT_ADMISSION_MAX_QUEUED"];
  const maxQueued =
    queuedRaw === undefined
      ? CHAT_ADMISSION_DEFAULT_MAX_QUEUED
      : (parsePositiveInteger(queuedRaw) ?? CHAT_ADMISSION_DEFAULT_MAX_QUEUED);
  return {
    chatCompletionsAdmission: createChatCompletionsAdmission({ maxExecutions, maxQueued }),
  };
}

export function resolveServeRuntimeIdentity(
  flags: ServeFlags,
  env: Readonly<Record<string, string | undefined>>,
): { runtimeRole?: string; runtimeMemoryBudgetBytes?: number } | { error: string } {
  // Flags override env vars: use the flag value when present, otherwise env.
  const roleRaw = flags.runtimeRole ?? env["LLAMACTL_AGENT_RUNTIME_ROLE"];
  const budgetRaw =
    flags.memoryBudgetBytes !== undefined
      ? String(flags.memoryBudgetBytes)
      : env["LLAMACTL_AGENT_MEMORY_BUDGET_BYTES"];
  const result: { runtimeRole?: string; runtimeMemoryBudgetBytes?: number } = {};

  if (roleRaw !== undefined && roleRaw !== "") {
    if (!RUNTIME_ROLE_RE.test(roleRaw)) {
      return {
        error: `agent serve: invalid LLAMACTL_AGENT_RUNTIME_ROLE: ${roleRaw} ${ROLE_HINT}`,
      };
    }
    result.runtimeRole = roleRaw;
  }

  if (budgetRaw !== undefined && budgetRaw !== "") {
    const parsed = parseBudgetBytes(budgetRaw);
    if (typeof parsed === "object") {
      return {
        error: `agent serve: invalid LLAMACTL_AGENT_MEMORY_BUDGET_BYTES: ${budgetRaw} ${BUDGET_HINT}`,
      };
    }
    result.runtimeMemoryBudgetBytes = parsed;
  }

  return result;
}

// #367: spread runtime identity fields into server options when present.
function runtimeIdentitySpread(
  identity: ReturnType<typeof resolveServeRuntimeIdentity>,
): Record<string, unknown> {
  if (typeof identity === "object" && !("error" in identity)) {
    return {
      ...("runtimeRole" in identity ? { runtimeRole: identity.runtimeRole } : {}),
      ...(identity.runtimeMemoryBudgetBytes !== undefined
        ? { runtimeMemoryBudgetBytes: identity.runtimeMemoryBudgetBytes }
        : {}),
    };
  }
  return {};
}

function managedExecutionOptions(
  cfg: ReturnType<typeof agentConfigMod.loadAgentConfig>,
): Pick<
  Parameters<typeof startAgentServer>[0],
  "executionAdmission" | "managedColdModelRuns" | "managedPeerColdCredentials"
> {
  return {
    ...(cfg.executionAdmission === undefined ? {} : { executionAdmission: cfg.executionAdmission }),
    ...(cfg.managedColdModelRuns === undefined
      ? {}
      : { managedColdModelRuns: cfg.managedColdModelRuns }),
    ...(cfg.managedPeerColdCredentials === undefined
      ? {}
      : {
          managedPeerColdCredentials: cfg.managedPeerColdCredentials.map(
            ({ name, tokenHash, models, chatModels, toolChatModels }) => ({
              name,
              tokenHash,
              models,
              ...(chatModels === undefined ? {} : { chatModels }),
              ...(toolChatModels === undefined ? {} : { toolChatModels }),
            }),
          ),
        }),
  };
}

function declaredModelOptions(
  cfg: ReturnType<typeof agentConfigMod.loadAgentConfig>,
): Pick<Parameters<typeof startAgentServer>[0], "declaredModels" | "declaredModelScope"> {
  if (process.env["LLAMACTL_DECLARED_MODELS"] !== "1") return {};
  return {
    declaredModels: true,
    ...(cfg.declaredModelScope === undefined ? {} : { declaredModelScope: cfg.declaredModelScope }),
  };
}

export function buildServeOptions(
  parsed: ServeFlags,
  cfg: ReturnType<typeof agentConfigMod.loadAgentConfig>,
  wiring: ServeWiring,
  dialNodeName: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Parameters<typeof startAgentServer>[0] {
  const { dialUrl, dialBearer, tunnelCentralOn, tunnelCentralBearer } = wiring;
  const identity = resolveServeRuntimeIdentity(parsed, env);
  // One reader backs both sandbox views, so they agree and an ignored block warns once.
  const sandboxBlock = agentConfigMod.sandboxBlockReader(join(parsed.dir, "agent.yaml"));
  const serverOptions = {
    bindHost: parsed.bindHost ?? cfg.bindHost,
    port: parsed.port ?? cfg.port,
    tokenHash: cfg.tokenHash,
    ...managedExecutionOptions(cfg),
    ...(cfg.unmanagedPeerInventory === true && cfg.nodeName !== undefined
      ? { nodeName: cfg.nodeName, unmanagedPeerInventory: true }
      : {}),
    ...buildPeerColdGatewayOptions(cfg, join(parsed.dir, "agent.yaml"), parsed.noAuth, env),
    // Named operator bearer tokens (#218), re-read on every request, so
    // 'agent token add' / 'revoke' apply without a restart.
    bearerTokens: agentConfigMod.bearerTokensReader(join(parsed.dir, "agent.yaml")),
    sandbox: (): NonNullable<ReturnType<typeof sandboxBlock>> =>
      sandboxBlock() ?? { enabled: false },
    sandboxBlock,
    // #218: when each bearer was last seen, persisted beside agent.yaml so
    // the last-used gauge survives a restart and `agent token list` can
    // show it. Labels only — never a token or a hash.
    bearerLastUsed: agentConfigMod.bearerLastUsedRecorder(
      agentConfigMod.bearerLastUsedPath(parsed.dir),
    ),
    tls: { certPath: cfg.certPath, keyPath: cfg.keyPath },
    // Publish cluster peers' fleet snapshots so peer models route through this
    // proxy with prefix-cache. No-op when listPeers() is empty (single-node).
    peerSnapshotPoll: true,
    ...declaredModelOptions(cfg),
    // Undefined → journal.ts resolves the default path (honors
    // $LLAMACTL_TUNNEL_JOURNAL and $DEV_STORAGE).
    ...(parsed.tunnelJournal ? { tunnelJournalPath: parsed.tunnelJournal } : {}),
    // Undefined → the fleet-snapshot route resolves
    // defaultFleetJournalPath() (honors $DEV_STORAGE). Set this so the
    // agent serves the SAME journal the supervisor writes.
    ...(parsed.fleetJournal ? { fleetJournalPath: parsed.fleetJournal } : {}),
    ...(dialUrl && dialBearer
      ? {
          tunnelDial: {
            url: dialUrl,
            bearer: dialBearer,
            nodeName: dialNodeName,
            // Stderr-only diagnostics — never include the bearer or
            // central URL in the transition line.
            onStateChange: (s): void => {
              process.stderr.write(`tunnel: ${s}\n`);
            },
          },
        }
      : {}),
    ...(tunnelCentralOn && tunnelCentralBearer
      ? {
          tunnelCentral: {
            expectedBearerHash: auth.hashToken(tunnelCentralBearer),
            // P4.1: agent.yaml's relay-only credentials, re-read per relay request.
            workerRpcRelay: agentConfigMod.workerRpcRelayReader(join(parsed.dir, "agent.yaml")),
            // onNodeConnect/onNodeDisconnect land in Slice D (journal).
          },
        }
      : {}),
    // InferenceRpcV1 (P4.1): agent.yaml's workerRpc block, re-read on every
    // RPC call. Absent or listing no version, nothing is advertised.
    ...(cfg.nodeName !== undefined
      ? {
          workerRpc: {
            workerId: cfg.nodeName,
            settings: agentConfigMod.workerRpcSettingsReader(join(parsed.dir, "agent.yaml")),
          },
        }
      : {}),
    // #278 DF-05: opt-in residency lease registry, off unless the env says on.
    ...(residencyLeasesOptIn(env) ? { residencyLeases: true } : {}),
    // #806 phase 3: engine scopes on unless the env opts out; the launcher
    // itself is published only on linux inside startAgentServer.
    ...engineScopeOption(env),
    // #520: an installed lease registry publishes the session timeout.
    ...residencySessionIdleOption(env),
    // #281 (DF-08): opt-in inference admission gate shared by
    // /v1/chat/completions, /v1/messages and /v1/responses, off by default.
    ...chatAdmissionOption(env),
    // #367: per-role runtime memory identity, flags override env vars.
    ...runtimeIdentitySpread(identity),
  } as Parameters<typeof startAgentServer>[0];
  if (parsed.noAuth !== undefined) {
    (serverOptions as Parameters<typeof startAgentServer>[0] & { noAuth?: boolean }).noAuth =
      parsed.noAuth;
  }
  return serverOptions;
}

/** Report a recognized startup failure to stderr; false → rethrow. */
function reportServeStartFailure(
  err: unknown,
  parsed: ServeFlags,
  cfg: ReturnType<typeof agentConfigMod.loadAgentConfig>,
): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (
    (message.includes("EADDRINUSE") || (message.includes("port") && message.includes("in use"))) &&
    typeof parsed.port === "number"
  ) {
    process.stderr.write(
      `agent: port ${String(parsed.port)} already in use, exiting (launchd will retry)\n`,
    );
    return true;
  }
  if (
    (message.includes("EPERM") || message.includes("ENOENT")) &&
    (message.includes(cfg.certPath) || message.includes(cfg.keyPath))
  ) {
    const path = message.includes(cfg.certPath) ? cfg.certPath : cfg.keyPath;
    process.stderr.write(`agent: cannot read cert path ${path}, exiting (launchd will retry)\n`);
    return true;
  }
  return false;
}

async function runServe(args: string[]): Promise<number> {
  if (args.some(isHelpFlag)) {
    process.stdout.write(SERVE_USAGE);
    return 0;
  }
  const parsed = parseServeFlags(args);
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const wiring = validateServeWiring(parsed);
  if ("error" in wiring) {
    process.stderr.write(wiring.error);
    return 1;
  }

  // #367: validate runtime identity (flags + env) before touching config.
  const identity = resolveServeRuntimeIdentity(parsed, process.env);
  if (typeof identity === "object" && "error" in identity) {
    process.stderr.write(`${identity.error}\n`);
    return 1;
  }

  const cfgPath = join(parsed.dir, "agent.yaml");
  await waitForReadable(cfgPath, 30_000);
  const cfg = agentConfigMod.loadAgentConfig(cfgPath);
  await waitForReadable(cfg.certPath, 30_000);
  await waitForReadable(cfg.keyPath, 30_000);
  const bindWarn = serveBindWarning(parsed.bindHost ?? cfg.bindHost, readCertSans(cfg.certPath));
  if (bindWarn !== null) process.stderr.write(bindWarn);
  const dialNodeName = parsed.tunnelNodeName ?? cfg.nodeName ?? "agent";

  let running;
  try {
    const options = buildServeOptions(parsed, cfg, wiring, dialNodeName);
    const managed = process.env["LLAMACTL_MANAGED_RESIDENCY"] === "1";
    const sessionWarn = residencySessionConfigWarning(process.env, options, managed);
    if (sessionWarn !== null) process.stderr.write(sessionWarn);
    running = managed
      ? await startManagedAgentServer(options, cfg.nodeName)
      : startAgentServer(options);
  } catch (err) {
    if (reportServeStartFailure(err, parsed, cfg)) return 1;
    throw err;
  }

  process.stdout.write(
    `agent listening on ${running.url}\n` +
      `  node: ${cfg.nodeName ?? "(unset)"}\n` +
      `  fp:   ${running.fingerprint ?? "(none)"}\n` +
      `press Ctrl-C to stop\n`,
  );

  await new Promise<void>((resolve) => {
    const handle = (): void => {
      resolve();
    };
    process.once("SIGINT", handle);
    process.once("SIGTERM", handle);
  });
  // running.stop() keeps the tunnel client (when present) up while the
  // HTTP server stops gracefully, and stops it before the forced stop —
  // see startAgentServer's stop().
  await running.stop();
  return 0;
}

async function runStatus(args: string[]): Promise<number> {
  if (args.some(isHelpFlag)) {
    process.stdout.write(STATUS_USAGE);
    return 0;
  }
  const parsed = parseStatusFlags(args);
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const cfgPath = join(parsed.dir, "agent.yaml");
  if (!existsSync(cfgPath)) {
    process.stderr.write(`no agent config at ${cfgPath}\n`);
    return 1;
  }
  const cfg = agentConfigMod.loadAgentConfig(cfgPath);
  const report = await collectAgentStatus({
    configPath: cfgPath,
    cfg,
    describeService: defaultDescribeService,
    findListenerAddresses: findTcpListenerAddresses,
    ...(parsed.host !== undefined ? { advertisedHost: parsed.host } : {}),
  });
  if (parsed.json) process.stdout.write(`${JSON.stringify(report)}\n`);
  else process.stdout.write(formatAgentStatus(report));
  return 0;
}

interface StatusFlags {
  dir: string;
  host?: string; // the host remote clients dial, for SAN coverage
  json: boolean;
}

function parseStatusFlags(args: string[]): StatusFlags | { error: string } {
  const flags: StatusFlags = { dir: agentConfigMod.defaultAgentDir(), json: false };
  for (const arg of args) {
    if (arg === "--json") {
      flags.json = true;
      continue;
    }
    const [k, v] = splitFlag(arg);
    if (v === undefined) return { error: `agent status: flag must be --key=value: ${arg}` };
    switch (k) {
      case "--dir":
        flags.dir = v;
        break;
      case "--host":
        flags.host = v;
        break;
      default:
        return { error: `agent status: unknown flag ${k}` };
    }
  }
  return flags;
}

function splitFlag(arg: string): [string, string | undefined] {
  const eq = arg.indexOf("=");
  if (eq < 0) return [arg, undefined];
  return [arg.slice(0, eq), arg.slice(eq + 1)];
}

async function waitForReadable(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      await access(path, fsConstants.R_OK);
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- Preserve existing CLI/test semantics while clearing strict lint debt.
  throw lastErr ?? new Error(`timed out waiting for ${path}`);
}

function dedupe<T>(xs: T[]): T[] {
  return Array.from(new Set(xs));
}
