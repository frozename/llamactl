/**
 * #218 — named operator bearer tokens. Each named token authenticates
 * the agent's authed API routes exactly as the primary bearer does and
 * can be revoked on its own; agent.yaml stores only the SHA-256 of each
 * token, and the running agent re-reads the block per request, so add
 * and revoke apply without a restart. The token itself is shown once,
 * by `add`, and never stored or logged anywhere else.
 */
import { agentConfig as agentConfigMod, auth } from "@llamactl/remote";
import { join } from "node:path";

import { chmodSync, existsSync, renameSync, unlinkSync, writeFileSync } from "../safe-fs.js";

export const TOKEN_USAGE = `Usage: llamactl agent token <subcommand> [flags]

Subcommands:
  add <name> [--out=<file>] [--json] [--dir=<path>]
      Mint a new named bearer token and record its hash in agent.yaml.
      The name matches [a-z0-9][a-z0-9._-]{0,62}; 'default' is reserved
      for the primary bearer. The token is printed once, on stdout, and
      is never shown again; with --out it is written to that file (mode
      0600) instead of printed.
  list [--json] [--dir=<path>]
      List the recorded tokens as name<TAB>createdAt, plus a third column
      when the entry has an expiry: expires=<iso> while it is still valid,
      expired=<iso> once the time has passed. A rotated-<ms> entry comes
      from 'rotate-token --grace' and holds the previous primary token;
      expired entries no longer authenticate and can be removed with
      'token revoke'. Hashes and tokens are never listed.
      A last column lastUsed=<iso> (--json: a lastUsedAt field) is added
      when the running agent has recorded a use of that token at or after
      the entry was created. It comes from bearer-last-used.json in the
      agent dir, is written by the agent at most once per minute per
      token, and survives restarts; no file, no column.
  revoke <name> [--dir=<path>]
      Drop the named token. The next request with it is refused. The
      token's recorded last use is dropped with it, along with any
      record left by a token no longer in agent.yaml.
  rename <old> <new> [--json] [--dir=<path>]
      Rename a recorded token, keeping its hash and createdAt, so the
      token itself keeps working. The new name follows the add rules.
      Use it to move a legacy token named 'default' off the reserved
      name; until then it is audited as token=named:default. The
      token's recorded last use carries to the new name, and a record
      left under the new name by a revoked token is dropped.

With --json, one JSON record (or array) goes to stdout and every note
goes to stderr. Tokens authenticate the agent's API routes immediately;
no restart is needed. --out is accepted only by add; list, revoke and
rename mint no token and refuse it.
`;

function isHelpFlag(arg: string): boolean {
  return arg === "--help" || arg === "-h";
}

function splitFlag(arg: string): [string, string | undefined] {
  const i = arg.indexOf("=");
  return i === -1 ? [arg, undefined] : [arg.slice(0, i), arg.slice(i + 1)];
}

interface TokenFlags {
  dir: string;
  out?: string;
  json: boolean;
}

function parseTokenFlags(args: string[]): TokenFlags | { error: string } {
  const flags: TokenFlags = { dir: agentConfigMod.defaultAgentDir(), json: false };
  for (const arg of args) {
    if (arg === "--json") {
      flags.json = true;
      continue;
    }
    const [k, v] = splitFlag(arg);
    if (v === undefined) return { error: `flag must be --key=value: ${arg}` };
    switch (k) {
      case "--dir":
        flags.dir = v;
        break;
      case "--out":
        flags.out = v;
        break;
      default:
        return { error: `unknown flag ${k}` };
    }
  }
  return flags;
}

function fail(msg: string): 1 {
  process.stderr.write(`agent token: ${msg}\n`);
  return 1;
}

/**
 * Write the token at 0600 even when `out` already exists at a wider mode:
 * a sibling temp file is created at 0600 and renamed over the target, so
 * the token is never readable at the old mode.
 */
export function writeTokenFile(out: string, token: string): void {
  const tmp = `${out}.tmp-${String(process.pid)}-${String(Date.now())}`;
  try {
    writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, out);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // the temp file may not exist; the original error stands
    }
    throw err;
  }
}

/** The recorded block, or null when absent. Fails on a malformed block. */
function readEntries(
  configPath: string,
  config: agentConfigMod.AgentConfig,
): agentConfigMod.AgentBearerTokens | null | 1 {
  if (config.bearerTokens === undefined) return null;
  const parsed = agentConfigMod.AgentBearerTokensSchema.safeParse(config.bearerTokens);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "invalid";
    return fail(`${configPath} has an invalid bearerTokens block (${reason}); fix it first`);
  }
  return parsed.data;
}

interface TokenState {
  configPath: string;
  config: agentConfigMod.AgentConfig;
  entries: agentConfigMod.AgentBearerTokens | null;
}

function loadTokenState(flags: TokenFlags): TokenState | 1 {
  const configPath = join(flags.dir, "agent.yaml");
  if (!existsSync(configPath)) {
    return fail(`${configPath} not found. Run 'llamactl agent init' first.`);
  }
  const config = agentConfigMod.loadAgentConfig(configPath);
  const entries = readEntries(configPath, config);
  if (entries === 1) return 1;
  return { configPath, config, entries };
}

/**
 * The block about to be written, re-checked against the same schema the
 * agent's reader applies, so a bug that would duplicate a name or hash
 * is refused instead of saved. Null (and nothing written) when it fails.
 */
function checkedBlock(
  configPath: string,
  entries: agentConfigMod.AgentBearerTokens,
): agentConfigMod.AgentBearerTokens | null {
  const parsed = agentConfigMod.AgentBearerTokensSchema.safeParse(entries);
  if (parsed.success) return parsed.data;
  const reason = parsed.error.issues[0]?.message ?? "invalid";
  fail(`refusing to write ${configPath}: the updated bearerTokens block is invalid (${reason})`);
  return null;
}

/** Refuse --out on a subcommand that mints no token. */
function outProblem(sub: string, flags: TokenFlags): string | null {
  return flags.out === undefined
    ? null
    : `--out applies only to add, which mints a token; ${sub} mints none`;
}

/** Why `name` cannot be given to a new or renamed entry, or null when it can. */
function newNameProblem(name: string): string | null {
  if (!agentConfigMod.BEARER_TOKEN_NAME.test(name)) {
    return `invalid token name ${name}: use 1-63 characters from a-z, 0-9, '.', '_', '-', starting with a-z or 0-9`;
  }
  // The schema still loads a legacy entry by this name, so the
  // reservation for new names is enforced here.
  if (name === agentConfigMod.PRIMARY_BEARER_NAME) {
    return agentConfigMod.RESERVED_BEARER_NAME_MESSAGE;
  }
  return null;
}

function tokenAdd(name: string | undefined, args: string[]): number {
  const flags = parseTokenFlags(args);
  if ("error" in flags) return fail(flags.error);
  if (name === undefined || name.length === 0) return fail("add requires a token name");
  const problem = newNameProblem(name);
  if (problem !== null) return fail(problem);
  const state = loadTokenState(flags);
  if (state === 1) return 1;
  if (state.entries?.some((e) => e.name === name)) {
    return fail(`a token named ${name} already exists; revoke it first`);
  }

  const minted = auth.generateToken();
  const entry: agentConfigMod.AgentBearerToken = {
    name,
    tokenHash: minted.hash,
    createdAt: new Date().toISOString(),
  };
  // Checked before the token file is written, so a refusal leaves
  // neither a token file nor a changed agent.yaml behind.
  const block = checkedBlock(state.configPath, [...(state.entries ?? []), entry]);
  if (block === null) return 1;

  // The token file first: if it can't be written the token would be
  // useless, and agent.yaml stays untouched rather than recording a
  // hash whose token was lost.
  if (flags.out !== undefined) {
    try {
      writeTokenFile(flags.out, minted.token);
    } catch (err) {
      return fail(`failed to write ${flags.out}: ${(err as Error).message}; ${name} not recorded`);
    }
  }
  agentConfigMod.saveAgentConfig({ ...state.config, bearerTokens: block }, state.configPath);

  reportAdd(flags, state.configPath, name, minted.token, entry.createdAt);
  return 0;
}

function reportAdd(
  flags: TokenFlags,
  configPath: string,
  name: string,
  token: string,
  createdAt: string,
): void {
  if (flags.json) {
    const record =
      flags.out === undefined ? { name, token, createdAt } : { name, out: flags.out, createdAt };
    process.stdout.write(`${JSON.stringify(record)}\n`);
    return;
  }
  process.stderr.write(
    `recorded ${name} in ${configPath}\nthe running agent accepts it on the next request\n`,
  );
  if (flags.out === undefined) process.stdout.write(`${token}\n`);
}

/**
 * The last use to show for an entry, or undefined when there is nothing to
 * show (#218). A record older than the entry is not shown: it belongs to a
 * revoked token that once held this name, and crediting a fresh token with
 * its predecessor's activity would hide the fact that nobody has used it.
 */
export function lastUsedFor(
  entry: agentConfigMod.AgentBearerToken,
  lastUsed: agentConfigMod.BearerLastUsed,
): string | undefined {
  const at = lastUsed[agentConfigMod.namedBearerAuditLabel(entry.name)];
  if (at === undefined) return undefined;
  return Date.parse(at) >= Date.parse(entry.createdAt) ? at : undefined;
}

/**
 * The last-used labels that survive a rename or revoke (#218): the primary
 * bearer, which agent.yaml names nowhere, plus every entry still recorded
 * afterwards. Anything else is the record of a token that no longer exists.
 */
function survivingBearerLabels(entries: readonly agentConfigMod.AgentBearerToken[]): Set<string> {
  const keep = new Set<string>([agentConfigMod.PRIMARY_BEARER_NAME]);
  for (const e of entries) keep.add(agentConfigMod.namedBearerAuditLabel(e.name));
  return keep;
}
/** The keep-set half of every last-used update this command makes. */
function filterBearerLastUsed(
  keep: ReadonlySet<string>,
  current: agentConfigMod.BearerLastUsed,
): agentConfigMod.BearerLastUsed {
  const kept: agentConfigMod.BearerLastUsed = {};
  for (const [label, at] of Object.entries(current)) {
    if (keep.has(label)) kept[label] = at;
  }
  return kept;
}

/**
 * Notes a failed bearer-last-used update. agent.yaml has already changed, so
 * this is one stderr line naming the path (never a token, a hash or the map)
 * and the command still exits 0; the stale record goes with the next rename
 * or revoke.
 */
function reportLastUsedFailure(path: string, err: unknown): void {
  const reason =
    (err as NodeJS.ErrnoException).code ??
    ((err as Error).message === "" ? "unknown error" : (err as Error).message);
  process.stderr.write(`could not update bearer last use in ${path}: ${reason}\n`);
}

/** The listed entry's expiry column: empty with none, expires= while valid, expired= after. */
function expiryColumn(entry: agentConfigMod.AgentBearerToken, t: number): string {
  if (entry.expiresAt === undefined) return "";
  return Date.parse(entry.expiresAt) > t
    ? `\texpires=${entry.expiresAt}`
    : `\texpired=${entry.expiresAt}`;
}

function tokenList(args: string[]): number {
  const flags = parseTokenFlags(args);
  if ("error" in flags) return fail(flags.error);
  const outIssue = outProblem("list", flags);
  if (outIssue !== null) return fail(outIssue);
  const state = loadTokenState(flags);
  if (state === 1) return 1;

  const t = Date.now();
  const lastUsed = agentConfigMod.readBearerLastUsed(agentConfigMod.bearerLastUsedPath(flags.dir));
  if (flags.json) {
    const listed = (state.entries ?? []).map((e) => {
      const at = lastUsedFor(e, lastUsed);
      return {
        name: e.name,
        createdAt: e.createdAt,
        ...(e.expiresAt !== undefined
          ? { expiresAt: e.expiresAt, expired: Date.parse(e.expiresAt) <= t }
          : {}),
        ...(at !== undefined ? { lastUsedAt: at } : {}),
      };
    });
    process.stdout.write(`${JSON.stringify(listed)}\n`);
    return 0;
  }
  if (state.entries === null || state.entries.length === 0) {
    process.stderr.write(`no named bearer tokens in ${state.configPath}\n`);
    return 0;
  }
  for (const e of state.entries) {
    const at = lastUsedFor(e, lastUsed);
    const used = at === undefined ? "" : `\tlastUsed=${at}`;
    process.stdout.write(`${e.name}\t${e.createdAt}${expiryColumn(e, t)}${used}\n`);
  }
  if (state.entries.some((e) => e.name === agentConfigMod.PRIMARY_BEARER_NAME)) {
    process.stderr.write(agentConfigMod.legacyDefaultBearerWarning(state.configPath));
  }
  return 0;
}

function tokenRename(
  oldName: string | undefined,
  newName: string | undefined,
  args: string[],
): number {
  const flags = parseTokenFlags(args);
  if ("error" in flags) return fail(flags.error);
  const outIssue = outProblem("rename", flags);
  if (outIssue !== null) return fail(outIssue);
  if (oldName === undefined || newName === undefined || oldName.length === 0) {
    return fail("rename requires the current and the new token name");
  }
  const problem = newNameProblem(newName);
  if (problem !== null) return fail(problem);
  const state = loadTokenState(flags);
  if (state === 1) return 1;
  if (!state.entries?.some((e) => e.name === oldName)) {
    return fail(`no token named ${oldName} in ${state.configPath}`);
  }
  if (state.entries.some((e) => e.name === newName)) {
    return fail(`a token named ${newName} already exists`);
  }

  const renamed = checkedBlock(
    state.configPath,
    state.entries.map((e) => (e.name === oldName ? { ...e, name: newName } : e)),
  );
  if (renamed === null) return 1;
  agentConfigMod.saveAgentConfig({ ...state.config, bearerTokens: renamed }, state.configPath);

  // The record follows the token, not the name it is stored under, and a
  // revoked token's record under the new name must not be inherited.
  const lastUsedPath = agentConfigMod.bearerLastUsedPath(flags.dir);
  const keep = survivingBearerLabels(renamed);
  const newLabel = agentConfigMod.namedBearerAuditLabel(newName);
  const oldLabel = agentConfigMod.namedBearerAuditLabel(oldName);
  try {
    agentConfigMod.updateBearerLastUsed(lastUsedPath, (cur) => {
      const kept = filterBearerLastUsed(keep, cur);
      Reflect.deleteProperty(kept, newLabel);
      const carried = cur[oldLabel];
      if (carried !== undefined) kept[newLabel] = carried;
      return kept;
    });
  } catch (err) {
    reportLastUsedFailure(lastUsedPath, err);
  }

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ renamed: oldName, to: newName })}\n`);
  } else {
    process.stderr.write(
      `renamed ${oldName} to ${newName} in ${state.configPath}\nthe token itself is unchanged and keeps working\n`,
    );
  }
  return 0;
}

function tokenRevoke(name: string | undefined, args: string[]): number {
  const flags = parseTokenFlags(args);
  if ("error" in flags) return fail(flags.error);
  const outIssue = outProblem("revoke", flags);
  if (outIssue !== null) return fail(outIssue);
  if (name === undefined || name.length === 0) return fail("revoke requires a token name");
  const state = loadTokenState(flags);
  if (state === 1) return 1;
  if (!state.entries?.some((e) => e.name === name)) {
    return fail(`no token named ${name} in ${state.configPath}`);
  }

  const remaining = state.entries.filter((e) => e.name !== name);
  const updated: agentConfigMod.AgentConfig = { ...state.config };
  if (remaining.length > 0) updated.bearerTokens = remaining;
  else Reflect.deleteProperty(updated, "bearerTokens");
  agentConfigMod.saveAgentConfig(updated, state.configPath);

  const lastUsedPath = agentConfigMod.bearerLastUsedPath(flags.dir);
  try {
    agentConfigMod.updateBearerLastUsed(lastUsedPath, (cur) =>
      filterBearerLastUsed(survivingBearerLabels(remaining), cur),
    );
  } catch (err) {
    reportLastUsedFailure(lastUsedPath, err);
  }

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ revoked: name, remaining: remaining.length })}\n`);
  } else {
    process.stderr.write(
      `revoked ${name} from ${state.configPath}\nthe running agent refuses it on the next request\n`,
    );
  }
  return 0;
}

export async function runAgentToken(args: string[]): Promise<number> {
  // 'help' counts only as the first argument, so `token add help` mints a
  // token named 'help'.
  if (args.length === 0 || args[0] === "help" || args.some(isHelpFlag)) {
    process.stdout.write(TOKEN_USAGE);
    return 0;
  }
  const [sub = "", ...rest] = args;
  const positional = rest.filter((a) => !a.startsWith("-"));
  const flagArgs = rest.filter((a) => a.startsWith("-"));
  const maxPositional = sub === "list" ? 0 : sub === "rename" ? 2 : 1;
  if (positional.length > maxPositional) {
    return fail(
      `unexpected argument ${String(positional[maxPositional])}; see 'llamactl agent token --help'`,
    );
  }
  switch (sub) {
    case "add":
      return await Promise.resolve(tokenAdd(positional[0], flagArgs));
    case "list":
      return await Promise.resolve(tokenList(flagArgs));
    case "revoke":
      return await Promise.resolve(tokenRevoke(positional[0], flagArgs));
    case "rename":
      return await Promise.resolve(tokenRename(positional[0], positional[1], flagArgs));
    default:
      return fail(`unknown subcommand ${sub}. See 'llamactl agent token --help'.`);
  }
}
