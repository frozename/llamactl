/**
 * Issue shows the token once on stdout and stores only its hash. Issue and
 * revoke re-emit all recognized non-opaque top-level keys, write the default
 * bindHost and port if omitted, and drop unknown top-level keys. Comments
 * survive only inside unchanged opaque blocks. Sandbox comments are lost.
 * The authorized-keys command prints the line to stdout.
 */
import type { z } from "zod";

import {
  type AgentConfig,
  defaultAgentDir,
  loadAgentConfig,
  otherCredentialHashes,
  saveAgentConfig,
} from "@llamactl/core/config/agent-config";
import {
  resolveSandboxBlock,
  SandboxConfigSchema,
} from "@llamactl/core/config/agent-sandbox-config";
import { auth } from "@llamactl/remote";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";

import fs, {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "../safe-fs.js";

const USAGE = `Usage: llamactl agent sandbox-credential <subcommand> [--dir <path>]

  issue <client-id> [--priority-cap <0..3>] [--maintenance] [--json]
      Show a new token once on stdout and store its hash in an existing sandbox block.
  revoke <client-id> [--disable]
      Remove a client. A running agent refuses it from the next request, ends its
      event streams within about a second and releases its leases once two sweeps
      in a row read agent.yaml without it; a read that fails counts for nothing.
      --disable also sets enabled: false in the same write; the last client of an
      enabled sandbox needs it. Issuing the same id again also ends that id's
      leases, so rotate a credential to a new id.
  list [--json]
      List client IDs, priority caps and maintenance access. Report enabled status on stderr.
  init-exec-key
      Create the configured exec token key if absent. The agent loads it on startup.
  authorized-keys-line --client <id> --pubkey <file|-> --from <ip> [--agent-bin <abs path>]
      Print an ed25519 forced-command line for a declared client. The line names
      this agent directory, which must be a clean absolute path.
      Use --agent-bin when running from source.

Issue and revoke re-emit all recognized non-opaque top-level keys, write
the default bindHost and port if omitted, and drop unknown top-level keys.
Comments survive only inside other opaque blocks. Sandbox comments are lost.
`;

const COMMAND_FLAGS = {
  issue: ["--priority-cap", "--maintenance", "--json"],
  revoke: ["--disable"],
  list: ["--json"],
  "init-exec-key": [],
  "authorized-keys-line": ["--pubkey", "--from", "--agent-bin", "--client"],
} as const;

const PUBLIC_KEY_LIMIT = 16 * 1024;
const KEY_TYPE = "ssh-ed25519";
const EXCLUSIVE_WRITE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const LOCK_WAIT_MS = 250;
const LOCK_RETRY_MS = 25;
// A holder writes its owner record right after creating the lock, so a lock without one
// (for example from a version that wrote no record) is abandoned once it is this old.
const UNOWNED_LOCK_STALE_MS = 10_000;
const LOCK_RECORD = /^([1-9]\d{0,9}) ([0-9a-f]{32})\n$/;

export interface AgentRuntime {
  main: string;
  execPath: string;
}

export interface SandboxCredentialDeps {
  readStdin?: () => string;
  runtime?: AgentRuntime;
  onSave?: (phase: "before" | "after") => void;
}

type SandboxBlock = z.output<typeof SandboxConfigSchema>;

interface RawSandboxBlock {
  enabled?: unknown;
  clients?: unknown[];
}

interface CredentialLock {
  path: string;
  fd: number;
  nonce: string;
}

interface LockOwner {
  ino: number;
  mtimeMs: number;
  pid: number | undefined;
  nonce: string | undefined;
}

interface ConfigEdit {
  path: string;
  config: AgentConfig;
  stamp: string | undefined;
  onSave: SandboxCredentialDeps["onSave"];
  lock: CredentialLock;
}

interface ParsedCommand {
  command: keyof typeof COMMAND_FLAGS;
  positionals: string[];
  values: Map<string, string>;
  switches: Set<string>;
}

class CredentialError extends Error {}

function requireClientId(id: string | undefined): string {
  // Keep this in step with the sandbox schema's client identity constraint.
  if (id === undefined || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(id)) {
    throw new CredentialError("a valid sandbox client id is required");
  }
  return id;
}

function isCommand(value: string): value is keyof typeof COMMAND_FLAGS {
  return Object.hasOwn(COMMAND_FLAGS, value);
}

function isHelp(arg: string): boolean {
  return arg === "help" || arg === "-h" || arg === "--help";
}

function readFlag(arg: string, rest: ArrayIterator<string>, parsed: ParsedCommand): void {
  const equals = arg.indexOf("=");
  const flag = equals === -1 ? arg : arg.slice(0, equals);
  const allowed: readonly string[] = COMMAND_FLAGS[parsed.command];
  if (flag !== "--dir" && !allowed.includes(flag)) {
    throw new CredentialError("unknown flag for this subcommand");
  }
  if (flag === "--maintenance" || flag === "--json" || flag === "--disable") {
    if (equals !== -1) throw new CredentialError(`${flag} does not take a value`);
    parsed.switches.add(flag);
    return;
  }
  const value = equals === -1 ? rest.next().value : arg.slice(equals + 1);
  if (value === undefined) throw new CredentialError(`${flag} requires a value`);
  parsed.values.set(flag, value);
}

function parseCommand(command: string, args: string[]): ParsedCommand | undefined {
  if (!isCommand(command)) throw new CredentialError("unknown subcommand (see --help)");
  const parsed: ParsedCommand = {
    command,
    positionals: [],
    values: new Map(),
    switches: new Set(),
  };
  const rest = args.values();
  for (const arg of rest) {
    if (arg === "-h" || arg === "--help") return undefined;
    if (arg.startsWith("-")) readFlag(arg, rest, parsed);
    else parsed.positionals.push(arg);
  }
  const takesClient = command === "issue" || command === "revoke";
  if (parsed.positionals.length > (takesClient ? 1 : 0)) {
    throw new CredentialError("unexpected positional argument");
  }
  return parsed;
}

function parsePriorityCap(value = "0"): number {
  if (!/^[0-3]$/.test(value)) {
    throw new CredentialError("--priority-cap must be an integer from 0 to 3");
  }
  return Number(value);
}

function readConfig(path: string): AgentConfig {
  try {
    return loadAgentConfig(path);
  } catch {
    throw new CredentialError("could not load agent.yaml");
  }
}

function requireBlock(raw: unknown): SandboxBlock {
  if (raw === undefined) throw new CredentialError("agent.yaml has no sandbox block");
  const parsed = SandboxConfigSchema.safeParse(raw);
  if (!parsed.success) throw new CredentialError("agent.yaml has an invalid sandbox block");
  return parsed.data;
}

function configStamp(path: string): string | undefined {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat === undefined
    ? undefined
    : [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function readLockOwner(path: string): LockOwner | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CredentialError(`could not read the credential lock ${path}`);
  }
  try {
    const { ino, mtimeMs } = fstatSync(fd);
    const buffer = Buffer.alloc(64);
    const record = LOCK_RECORD.exec(buffer.toString("utf8", 0, readSync(fd, buffer, 0, 64, 0)));
    const pid = record?.[1] === undefined ? undefined : Number(record[1]);
    return { ino, mtimeMs, pid, nonce: record?.[2] };
  } finally {
    closeSync(fd);
  }
}

function ownerRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists under another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function abandoned(owner: LockOwner): boolean {
  return owner.pid === undefined
    ? Date.now() - owner.mtimeMs > UNOWNED_LOCK_STALE_MS
    : !ownerRunning(owner.pid);
}

function removeAbandonedLock(path: string, owner: LockOwner): void {
  const moved = `${path}.abandoned-${String(process.pid)}-${randomBytes(8).toString("hex")}`;
  try {
    renameSync(path, moved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new CredentialError(`could not remove the abandoned credential lock ${path}`);
  }
  try {
    // Another command replaced the abandoned lock first: put its lock back.
    if (lstatSync(moved).ino !== owner.ino) linkSync(moved, path);
  } catch {
    // A third command holds the path now. The owner of the moved lock sees it is gone before saving.
  } finally {
    unlinkSync(moved);
  }
}

function createLock(path: string): CredentialLock | undefined {
  let fd: number;
  try {
    fd = openSync(path, EXCLUSIVE_WRITE_FLAGS, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw new CredentialError("could not save agent.yaml: could not create its credential lock");
  }
  const nonce = randomBytes(16).toString("hex");
  try {
    writeSync(fd, `${String(process.pid)} ${nonce}\n`);
  } catch {
    closeSync(fd);
    unlinkSync(path);
    throw new CredentialError("could not save agent.yaml: could not write its credential lock");
  }
  return { path, fd, nonce };
}

function holdsLock(lock: CredentialLock): boolean {
  try {
    return readLockOwner(lock.path)?.nonce === lock.nonce;
  } catch {
    return false;
  }
}

function releaseLock(lock: CredentialLock): void {
  try {
    closeSync(lock.fd);
  } finally {
    // A lock that changed hands belongs to its new owner.
    if (holdsLock(lock)) unlinkSync(lock.path);
  }
}

async function acquireLock(path: string): Promise<CredentialLock> {
  const deadline = performance.now() + LOCK_WAIT_MS;
  let owner: LockOwner | undefined;
  for (;;) {
    const lock = createLock(path);
    if (lock !== undefined) return lock;
    owner = readLockOwner(path);
    const remaining = deadline - performance.now();
    if (owner !== undefined && abandoned(owner)) removeAbandonedLock(path, owner);
    else if (remaining > 0) await Bun.sleep(Math.min(LOCK_RETRY_MS, remaining));
    else break;
  }
  const holder = owner?.pid === undefined ? "" : ` held by pid ${String(owner.pid)}`;
  throw new CredentialError(
    `timed out waiting for the credential lock ${path}${holder}; if no credential command is running, remove the lock file and retry`,
  );
}

async function editConfig<T>(
  path: string,
  onSave: ConfigEdit["onSave"],
  edit: (snapshot: ConfigEdit) => T,
): Promise<T> {
  const lock = await acquireLock(`${path}.sandbox-credential.lock`);
  try {
    const stamp = configStamp(path);
    const config = readConfig(path);
    return edit({ path, config, stamp, onSave, lock });
  } finally {
    releaseLock(lock);
  }
}

function verifyClient(
  path: string,
  id: string,
  tokenHash: string | undefined,
  disabled: boolean,
): void {
  try {
    const block = requireBlock(readConfig(path).sandbox);
    if (
      block.clients?.find((client) => client.id === id)?.tokenHash === tokenHash &&
      (!disabled || !block.enabled)
    )
      return;
  } catch {
    // A read or parse failure also prevents confirmation.
  }
  throw new CredentialError("could not verify the sandbox client change in agent.yaml");
}

function saveBlock(
  { path, config, stamp, onSave, lock }: ConfigEdit,
  edited: RawSandboxBlock,
  id: string,
  tokenHash?: string,
): void {
  if (!SandboxConfigSchema.safeParse(edited).success) {
    throw new CredentialError("refusing to write an invalid sandbox block");
  }
  const { warning } = resolveSandboxBlock(edited, otherCredentialHashes(config, config));
  if (warning !== undefined) throw new CredentialError(warning);
  onSave?.("before");
  if (!holdsLock(lock)) {
    throw new CredentialError("the credential lock was taken over; retry the command");
  }
  if (configStamp(path) !== stamp) {
    throw new CredentialError("agent.yaml changed while editing; retry the command");
  }
  try {
    saveAgentConfig({ ...config, sandbox: edited }, path);
  } catch {
    throw new CredentialError("could not save agent.yaml");
  }
  onSave?.("after");
  verifyClient(path, id, tokenHash, edited.enabled === false);
}

function issue(
  snapshot: ConfigEdit,
  id: string,
  metadata: { priorityCap: number; maintenance: boolean },
): string {
  const { config } = snapshot;
  const block = requireBlock(config.sandbox);
  if (block.clients?.some((client) => client.id === id) === true) {
    throw new CredentialError("sandbox client already exists");
  }
  const token = auth.generateSandboxToken();
  const tokenHash = auth.hashToken(token);
  if (
    block.clients?.some((client) => client.tokenHash === tokenHash) === true ||
    otherCredentialHashes(config, config).includes(tokenHash)
  ) {
    throw new CredentialError("the new sandbox token hash matches an existing credential");
  }
  const edited = structuredClone(config.sandbox as RawSandboxBlock);
  edited.clients = [...(edited.clients ?? []), { id, tokenHash, ...metadata }];
  saveBlock(snapshot, edited, id, tokenHash);
  return token;
}

function revoke(snapshot: ConfigEdit, id: string, disable: boolean): void {
  const { config } = snapshot;
  const block = requireBlock(config.sandbox);
  const index = block.clients?.findIndex((client) => client.id === id) ?? -1;
  if (index === -1) throw new CredentialError("unknown sandbox client");
  if (block.controlKeys.some((key) => key.clients.includes(id))) {
    throw new CredentialError("sandbox client is still referenced by controlKeys");
  }
  const edited = structuredClone(config.sandbox as RawSandboxBlock);
  if (disable) edited.enabled = false;
  const remaining = edited.clients?.filter((_, i) => i !== index) ?? [];
  if (remaining.length > 0) edited.clients = remaining;
  else if (block.enabled && !disable)
    throw new CredentialError(
      `cannot revoke the last client while sandbox is enabled; 'revoke ${id} --disable' revokes it and disables the sandbox`,
    );
  else delete edited.clients;
  saveBlock(snapshot, edited, id);
}

function list(path: string, json: boolean): void {
  const { sandbox } = readConfig(path);
  const block = sandbox === undefined ? undefined : requireBlock(sandbox);
  const clients = (block?.clients ?? []).map(({ id, priorityCap, maintenance }) => ({
    id,
    priorityCap,
    maintenance,
  }));
  process.stderr.write(`sandbox enabled=${String(block?.enabled ?? false)}\n`);
  if (json) {
    process.stdout.write(`${JSON.stringify(clients)}\n`);
    return;
  }
  for (const { id, priorityCap, maintenance } of clients) {
    process.stdout.write(
      `${id} priorityCap=${String(priorityCap)} maintenance=${String(maintenance)}\n`,
    );
  }
}

function writeExecKey(fd: number): void {
  const key = randomBytes(32);
  let offset = 0;
  while (offset < key.length) {
    const written = writeSync(fd, key, offset, key.length - offset);
    if (written === 0) throw new CredentialError("could not write the exec token key");
    offset += written;
  }
}

function syncKeyDirectory(parent: string): void {
  try {
    const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Directory fsync support varies by filesystem.
  }
}

function publishExecKey(path: string, parent: string): void {
  const suffix = `${String(process.pid)}-${randomBytes(8).toString("hex")}`;
  const tmp = join(parent, `.${basename(path)}.tmp-${suffix}`);
  const fd = openSync(tmp, EXCLUSIVE_WRITE_FLAGS, 0o600);
  try {
    try {
      writeExecKey(fd);
      // Explicitly set the owner bits even under a restrictive umask.
      fs.fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(tmp, path);
  } finally {
    unlinkSync(tmp);
  }
  syncKeyDirectory(parent);
}

function initExecKey(path: string | undefined): void {
  if (path === undefined || !isAbsolute(path)) {
    throw new CredentialError("sandbox.execTokenKeyFile must be an absolute path");
  }
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (
      !existing.isFile() ||
      (existing.mode & 0o077) !== 0 ||
      existing.uid !== process.getuid?.()
    ) {
      throw new CredentialError(
        "existing exec token key must be a private regular file owned by the current user",
      );
    }
    if (existing.size < 32 || existing.size > 4096) {
      throw new CredentialError("existing exec token key must contain 32 to 4096 bytes");
    }
    process.stderr.write("exec token key exists\n");
    return;
  }

  const parent = dirname(path);
  if (statSync(parent, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new CredentialError("exec token key parent must be an existing directory");
  }
  try {
    publishExecKey(path, parent);
  } catch {
    throw new CredentialError("could not create the exec token key exclusively");
  }
  process.stderr.write("created exec token key; a running agent picks it up after a restart\n");
}

function readBounded(fd: number): string {
  // Allow one overflow byte so a complete line of exactly the limit still works.
  const buffer = Buffer.alloc(PUBLIC_KEY_LIMIT + 1);
  let length = 0;
  while (length < buffer.length) {
    const count = readSync(fd, buffer, length, buffer.length - length, null);
    if (count === 0) break;
    length += count;
  }
  if (length > PUBLIC_KEY_LIMIT) throw new CredentialError("public key exceeds 16 KiB");
  return buffer.toString("utf8", 0, length);
}

function readPublicKey(path: string, readStdin?: () => string): string {
  try {
    if (path === "-") return readStdin === undefined ? readBounded(0) : readStdin();
    const fd = openSync(path, "r");
    try {
      return readBounded(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof CredentialError) throw error;
    throw new CredentialError("could not read the public key");
  }
}

function validKeyBlob(blob: string): boolean {
  const bytes = Buffer.from(blob, "base64");
  return (
    bytes.length === 51 &&
    bytes.toString("base64") === blob &&
    bytes.readUInt32BE(0) === 11 &&
    bytes.subarray(4, 15).equals(Buffer.from(KEY_TYPE)) &&
    bytes.readUInt32BE(15) === 32
  );
}

export function parseEd25519PublicKey(text: string): string {
  if (Buffer.byteLength(text) > PUBLIC_KEY_LIMIT)
    throw new CredentialError("public key exceeds 16 KiB");
  const line = text.endsWith("\n") ? text.slice(0, -1) : text;
  const blob = /^ssh-ed25519 ([A-Za-z0-9+/=]+)(?: .*)?$/u.exec(line)?.[1];
  if (blob === undefined || /["\p{Cc}\p{Zl}\p{Zp}]/u.test(line) || !validKeyBlob(blob)) {
    throw new CredentialError("expected a single canonical ssh-ed25519 public key");
  }
  return `${KEY_TYPE} ${blob}`;
}

/** A path written into the forced command, which sshd runs through the account's shell. */
function commandPath(path: string, flag: "--agent-bin" | "--dir"): string {
  if (
    !/^\/[A-Za-z0-9._/+-]+$/.test(path) ||
    normalize(path) !== path ||
    path.split("/").includes("..")
  ) {
    throw new CredentialError(`${flag} must be a clean absolute path without shell metacharacters`);
  }
  return path;
}

export function resolveAgentBinary(runtime: AgentRuntime, override?: string): string {
  const path = override ?? (runtime.main.startsWith("/$bunfs/") ? runtime.execPath : undefined);
  if (path === undefined)
    throw new CredentialError("--agent-bin is required when running from source");
  return commandPath(path, "--agent-bin");
}

export function authorizedKeysLine(options: {
  from: string;
  agentBin: string;
  agentDir: string;
  clientId: string;
  publicKey: string;
}): string {
  const { from, agentBin, agentDir, clientId, publicKey } = options;
  if (isIP(from) === 0 || from.includes("%")) {
    throw new CredentialError("--from must be a single literal IPv4 or IPv6 address");
  }
  // The agent directory is pinned here so the forced command never consults the session environment.
  const command = `${commandPath(agentBin, "--agent-bin")} agent sandbox-exec --dir ${commandPath(agentDir, "--dir")} --client ${requireClientId(clientId)}`;
  return `restrict,from="${from}",command="${command}" ${parseEd25519PublicKey(publicKey)}\n`;
}

function printAuthorizedKey(
  agentDir: string,
  path: string,
  flags: Map<string, string>,
  deps: SandboxCredentialDeps,
): void {
  const clientId = requireClientId(flags.get("--client"));
  const from = flags.get("--from");
  const pubkey = flags.get("--pubkey");
  if (from === undefined || pubkey === undefined || pubkey === "") {
    throw new CredentialError("--from and --pubkey are required");
  }
  const block = requireBlock(readConfig(path).sandbox);
  if (block.clients?.some(({ id }) => id === clientId) !== true) {
    throw new CredentialError("unknown sandbox client");
  }
  const runtime = deps.runtime ?? { main: Bun.main, execPath: process.execPath };
  const agentBin = resolveAgentBinary(runtime, flags.get("--agent-bin"));
  const publicKey = readPublicKey(pubkey, deps.readStdin);
  process.stdout.write(authorizedKeysLine({ from, agentBin, agentDir, clientId, publicKey }));
}

async function execute(parsed: ParsedCommand, deps: SandboxCredentialDeps): Promise<void> {
  const { command, positionals, values, switches } = parsed;
  const agentDir = resolve(values.get("--dir") ?? defaultAgentDir());
  const path = join(agentDir, "agent.yaml");
  switch (command) {
    case "issue": {
      const id = requireClientId(positionals[0]);
      const priorityCap = parsePriorityCap(values.get("--priority-cap"));
      const maintenance = switches.has("--maintenance");
      const token = await editConfig(path, deps.onSave, (snapshot) =>
        issue(snapshot, id, { priorityCap, maintenance }),
      );
      process.stdout.write(
        switches.has("--json") ? `${JSON.stringify({ clientId: id, token })}\n` : `${token}\n`,
      );
      process.stderr.write("sandbox token shown once; store it now\n");
      return;
    }
    case "revoke": {
      const id = requireClientId(positionals[0]);
      const disable = switches.has("--disable");
      await editConfig(path, deps.onSave, (snapshot) => {
        revoke(snapshot, id, disable);
      });
      process.stderr.write(
        disable
          ? "revoked sandbox client and disabled the sandbox; a running agent stops sandbox use without a restart, and enabling it again needs a restart unless the sandbox service started when the agent did\n"
          : "revoked sandbox client\n",
      );
      return;
    }
    case "list": {
      list(path, switches.has("--json"));
      return;
    }
    case "init-exec-key": {
      initExecKey(requireBlock(readConfig(path).sandbox).execTokenKeyFile);
      return;
    }
    case "authorized-keys-line": {
      printAuthorizedKey(agentDir, path, values, deps);
      return;
    }
  }
}

export async function runAgentSandboxCredential(
  [command, ...args]: string[],
  deps: SandboxCredentialDeps = {},
): Promise<number> {
  try {
    const parsed =
      command === undefined || isHelp(command) ? undefined : parseCommand(command, args);
    if (parsed === undefined) process.stdout.write(USAGE);
    else await execute(parsed, deps);
    return 0;
  } catch (error) {
    const message =
      error instanceof CredentialError ? error.message : "sandbox credential operation failed";
    process.stderr.write(`agent sandbox-credential: ${message}\n`);
    return 1;
  }
}
