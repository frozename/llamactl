import { agentConfig as agentConfigMod, bootstrapTokens } from "@llamactl/remote";

const USAGE = `llamactl deploy-node — mint a bootstrap token for a new node

USAGE:
  llamactl deploy-node <name> [--central-url=<url>] [--ttl=<minutes>]
  llamactl deploy-node --list
  llamactl deploy-node --prune

Mints a single-use, short-lived token the target host presents to this
control plane when it POSTs /register during the curl-pipe-sh install
flow. Prints a one-liner the operator pastes on the target host.

The plaintext token is shown exactly once — re-run this command if the
target install is delayed past --ttl (default 15 min).

FLAGS:
  --central-url=<url>   URL the target host will reach this control
                        plane at. Defaults to inferring from
                        ~/.llamactl/agent.yaml (if present).
  --ttl=<minutes>       Token lifetime in minutes. Default 15.
  --kill-mode=process|mixed
                        systemd KillMode for the agent unit the install
                        script writes. Default process; mixed is the #806
                        opt-in; the install script refuses it while other
                        processes share the unit's cgroup, while its drop-ins
                        leave LLAMACTL_ENGINE_SCOPE=off, or the systemd user
                        manager environment sets it off.
                        It warns, without refusing, unless the scope it
                        resolves is exactly LLAMACTL_ENGINE_SCOPE=require.
  --list                Enumerate outstanding tokens (name, state,
                        expiry). Plaintext never redisplayed.
  --prune               Remove used + expired tokens from disk.
`;

interface DeployFlags {
  name: string;
  centralUrl: string | null;
  ttlMinutes: number;
  killMode: "process" | "mixed";
}

function inferCentralUrl(): string | null {
  try {
    const agent = agentConfigMod.loadAgentConfig();
    return `https://${agent.bindHost}:${String(agent.port)}`;
  } catch {
    return null;
  }
}

/** Apply one deploy arg; returns "ok" / "help" / "error". */
function applyDeployFlag(arg: string, flags: DeployFlags): "ok" | "help" | "error" {
  if (arg === "--help" || arg === "-h") {
    process.stdout.write(USAGE);
    return "help";
  }
  const eq = arg.indexOf("=");
  if (!arg.startsWith("--") || eq < 0) {
    process.stderr.write(`deploy-node: unknown arg ${arg}\n\n${USAGE}`);
    return "error";
  }
  const key = arg.slice(2, eq);
  const value = arg.slice(eq + 1);
  switch (key) {
    case "central-url":
      flags.centralUrl = value;
      return "ok";
    case "ttl": {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        process.stderr.write(`deploy-node: --ttl must be a positive integer (minutes)\n`);
        return "error";
      }
      flags.ttlMinutes = parsed;
      return "ok";
    }
    case "kill-mode":
      if (value !== "process" && value !== "mixed") {
        process.stderr.write(`deploy-node: --kill-mode must be process|mixed (got ${value})\n`);
        return "error";
      }
      flags.killMode = value;
      return "ok";
    default:
      process.stderr.write(`deploy-node: unknown flag --${key}\n\n${USAGE}`);
      return "error";
  }
}

type ParseResult =
  | { mode: "deploy"; flags: DeployFlags }
  | { mode: "list" }
  | { mode: "prune" }
  | { mode: "help" }
  | { mode: "error" };

function parseFlags(argv: string[]): ParseResult {
  if (argv[0] === "--help" || argv[0] === "-h") {
    process.stdout.write(USAGE);
    return { mode: "help" };
  }
  if (argv.length === 0) {
    process.stderr.write(`deploy-node: node name is required\n\n${USAGE}`);
    return { mode: "error" };
  }
  if (argv[0] === "--list") return { mode: "list" };
  if (argv[0] === "--prune") return { mode: "prune" };

  const name = argv[0];
  if (!name || name.startsWith("--")) {
    process.stderr.write(`deploy-node: node name is required\n\n${USAGE}`);
    return { mode: "error" };
  }
  const flags: DeployFlags = {
    name,
    centralUrl: null,
    ttlMinutes: 15,
    killMode: "process",
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const r = applyDeployFlag(arg, flags);
    if (r === "help") return { mode: "help" };
    if (r === "error") return { mode: "error" };
  }
  return { mode: "deploy", flags };
}

function formatList(): void {
  const rows = bootstrapTokens.listBootstrapTokens();
  if (rows.length === 0) {
    process.stdout.write("no outstanding bootstrap tokens\n");
    return;
  }
  const now = new Date();
  for (const { record } of rows) {
    const expired = now > new Date(record.expiresAt);
    const state = record.used ? "used" : expired ? "expired" : "fresh";
    process.stdout.write(
      `${record.nodeName}\t${state}\texpires=${record.expiresAt}\tcentral=${record.centralUrl}\n`,
    );
  }
}

// eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
export async function runDeployNode(argv: string[]): Promise<number> {
  const parsed = parseFlags(argv);
  if (parsed.mode === "help") return 0;
  if (parsed.mode === "error") return 1;

  if (parsed.mode === "list") {
    formatList();
    return 0;
  }
  if (parsed.mode === "prune") {
    const removed = bootstrapTokens.pruneBootstrapTokens();
    process.stdout.write(`pruned ${String(removed)} used+expired token(s)\n`);
    return 0;
  }

  const centralUrl = parsed.flags.centralUrl ?? inferCentralUrl();
  if (!centralUrl) {
    process.stderr.write(
      "deploy-node: --central-url is required (could not infer from ~/.llamactl/agent.yaml).\n" +
        "Hint: run `llamactl agent init` on this host first, or pass --central-url=https://<host>:<port>.\n",
    );
    return 1;
  }

  const { token, record } = bootstrapTokens.generateBootstrapToken({
    nodeName: parsed.flags.name,
    centralUrl,
    ttlMs: parsed.flags.ttlMinutes * 60_000,
  });

  const installUrl =
    parsed.flags.killMode === "mixed"
      ? `${centralUrl}/install-agent.sh?token=${token}&killMode=mixed`
      : `${centralUrl}/install-agent.sh?token=${token}`;
  const extraNote =
    parsed.flags.killMode === "mixed"
      ? `  (KillMode=mixed: an agent restart kills every process in the agent's cgroup, so engines survive only if each runs in its own systemd scope;\n` +
        `   an engine spawned inside the agent cgroup (no user bus, LLAMACTL_ENGINE_SCOPE=off, or a failed scope setup) is still killed. The install script\n` +
        `   refuses while other processes already share an existing unit's cgroup or that cgroup cannot be read, while the unit's drop-ins (their Environment=\n` +
        `   settings or the EnvironmentFile= files they name) leave LLAMACTL_ENGINE_SCOPE=off, while a drop-in EnvironmentFile= path has a systemd specifier\n` +
        `   it cannot resolve, while the systemd user manager environment sets LLAMACTL_ENGINE_SCOPE=off or cannot be read, while a drop-in systemd lists\n` +
        `   cannot be read, and when a unit loaded at its first check cannot be re-read right before the unit write. Once its first-check refusals pass, it\n` +
        `   warns, without refusing, unless LLAMACTL_ENGINE_SCOPE resolves to exactly require. It reads drop-ins only for a unit systemd has already loaded,\n` +
        `   so on a fresh node it warns even when a drop-in already sets Environment=LLAMACTL_ENGINE_SCOPE=require; the systemd user manager environment\n` +
        `   (systemctl --user set-environment LLAMACTL_ENGINE_SCOPE=require) is read either way. systemd (Linux) installs only; no effect on macOS launchd.)\n`
      : "";
  process.stdout.write(
    `Bootstrap token minted for node '${record.nodeName}'.\n` +
      `Expires: ${record.expiresAt}  (${String(parsed.flags.ttlMinutes)} minute(s))\n` +
      `\n` +
      `On the target host, run:\n` +
      `  curl -fsSL '${installUrl}' | sh\n` +
      `\n` +
      extraNote +
      `The token is single-use and never redisplayed — re-run this command if the install is delayed.\n`,
  );
  return 0;
}
