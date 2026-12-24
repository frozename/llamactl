import { dirname, join } from "node:path";
import {
  isMap,
  isNode,
  isScalar,
  parseDocument,
  parse as parseYaml,
  stringify as stringifyYaml,
} from "yaml";
import { z } from "zod";

import {
  InferenceRpcVersionSchema,
  InferenceServiceClaimsV1Schema,
} from "../inference/rpc-schema.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "../safe-fs.js";
import { resolveSandboxBlock, type SandboxSettings } from "./agent-sandbox-config.js";
import { llamactlHome, nonEmpty } from "./env.js";

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * A worker-RPC service credential (P4.1), bound to the claims every
 * request presenting it gets. The worker keeps two values derived from
 * the token, never the token itself: `tokenHash`, its SHA-256 (the agent
 * bearer's mechanics), checks it on the direct path; `tunnelKey`,
 * HMAC-SHA256(token, "llamactl-worker-rpc-token\0" + this worker's tunnel
 * node name), checks the single-use tokens tunnel callers derive from it.
 * Without `tunnelKey` the binding refuses tunnel callers. Rotate by adding
 * the new credential's binding, moving callers over, then removing the old
 * one; revoke by removing the binding.
 */
export const AgentWorkerRpcCredentialSchema = InferenceServiceClaimsV1Schema.extend({
  tokenHash: z.string().regex(SHA256_HEX),
  tunnelKey: z.string().regex(SHA256_HEX).optional(),
}).refine((binding) => binding.tunnelKey !== binding.tokenHash, {
  message: "tunnelKey must be derived from the token, not be its hash",
  path: ["tunnelKey"],
});
export type AgentWorkerRpcCredential = z.infer<typeof AgentWorkerRpcCredentialSchema>;

/**
 * The optional InferenceRpcV1 worker block. Absent or with no versions,
 * the RPC is not advertised; emptying `versions` stops the advertisement
 * for new requests while active streams drain.
 */
export const AgentWorkerRpcSchema = z.object({
  versions: z.array(InferenceRpcVersionSchema).default([]),
  serviceCredentials: z.array(AgentWorkerRpcCredentialSchema).default([]),
  /**
   * Unsettled attempts one owner, a (serviceId, credentialScopeId), may
   * hold. Unset, the share depends on how many distinct owners the
   * bindings that may submit name (serve.ts). An invalid value is
   * dropped alone rather than failing the block, which would drop every
   * credential binding with it and strand the attempts they already hold.
   */
  maxActiveAttemptsPerOwner: z.number().int().positive().optional().catch(undefined),
});
export type AgentWorkerRpc = z.infer<typeof AgentWorkerRpcSchema>;

/**
 * Central's relay-only credentials (P4.1 X5), each stored only as the
 * SHA-256 of its token. A relay-only credential admits one thing:
 * relaying a worker-RPC procedure call to a tunneled node. It opens no other
 * route, and the node still verifies the caller's service token. List
 * the new hash beside the old one to rotate, then drop the old one.
 */
export const AgentWorkerRpcRelaySchema = z.object({
  tokenHashes: z.array(z.string().regex(SHA256_HEX)).default([]),
});
export type AgentWorkerRpcRelay = z.infer<typeof AgentWorkerRpcRelaySchema>;

/** The name a named operator bearer token (#218) is recorded and revoked by. */
export const BEARER_TOKEN_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/**
 * The name audit records give the primary agent.yaml tokenHash bearer
 * (#218). It is reserved for new entries: `agent token add` and
 * `agent token rename` refuse it, so an audit line reading
 * token=default always means the primary.
 *
 * Agents created before the reservation may already record a named
 * token called 'default'. Such an entry still loads and authenticates
 * (refusing it would silently drop every named token on upgrade), but
 * it is audited under {@link LEGACY_DEFAULT_BEARER_LABEL} and the agent
 * warns once that it should be renamed.
 */
export const PRIMARY_BEARER_NAME = "default";

/** Why a new named token may not be called {@link PRIMARY_BEARER_NAME}. */
export const RESERVED_BEARER_NAME_MESSAGE = `token name '${PRIMARY_BEARER_NAME}' is reserved for the primary bearer; choose another name`;

/**
 * The audit and metric label of a legacy named token called 'default'
 * (#218). The ':' lies outside {@link BEARER_TOKEN_NAME}, so no named
 * token can carry this label, and it has no space, quote or '=', so it
 * stays a single field in the `token=<name>` stderr line and a plain
 * Prometheus label value.
 */
export const LEGACY_DEFAULT_BEARER_LABEL = `named:${PRIMARY_BEARER_NAME}`;

/**
 * The label audit records and metrics give a named token: its name,
 * except a legacy entry called 'default', which gets
 * {@link LEGACY_DEFAULT_BEARER_LABEL} so it never reads as the primary.
 */
export function namedBearerAuditLabel(name: string): string {
  return name === PRIMARY_BEARER_NAME ? LEGACY_DEFAULT_BEARER_LABEL : name;
}

/** The one-time note for an agent.yaml that records a legacy named token called 'default'. */
export function legacyDefaultBearerWarning(path: string): string {
  return (
    `[agent] ${path}: the named bearer token '${PRIMARY_BEARER_NAME}' shares the primary ` +
    `bearer's reserved name; it still authenticates and is audited as ` +
    `token=${LEGACY_DEFAULT_BEARER_LABEL}. Rename it with ` +
    `'llamactl agent token rename ${PRIMARY_BEARER_NAME} <new-name>' (the token itself is unchanged)\n`
  );
}

/**
 * A named operator bearer token (#218), stored only as the SHA-256 of its
 * token, like the primary bearer. Each one authenticates the agent's
 * authed API routes exactly as `tokenHash` does, and can be revoked on
 * its own; the primary bearer rotates wholesale with `rotate-token`.
 *
 * With `expiresAt` the entry stops authenticating once that time passes,
 * with no restart and no file change needed: the reader re-checks it on
 * every request (#218 rotate-token --grace records the previous primary
 * under such an expiring entry).
 */
export const AgentBearerTokenSchema = z.object({
  // 'default' is accepted here on purpose: a legacy entry by that name
  // must keep authenticating. New entries are refused it by the CLI.
  name: z.string().regex(BEARER_TOKEN_NAME),
  tokenHash: z.string().regex(SHA256_HEX),
  createdAt: z.string().min(1),
  expiresAt: z
    .string()
    .refine((s) => Number.isFinite(Date.parse(s)), {
      message: "expiresAt must be an ISO-8601 timestamp",
    })
    .optional(),
});
export type AgentBearerToken = z.infer<typeof AgentBearerTokenSchema>;

/**
 * What the bearer-token reader hands out. Zod infers `expiresAt` as
 * `string | undefined`, which `exactOptionalPropertyTypes` refuses to
 * assign to an `expiresAt?: string` consumer, while a plain
 * `expiresAt?: string` shape is refused on the way out of a zod parse;
 * the union of both shapes is assignable in either direction, so every
 * parsed entry fits it and every entry satisfies an expiry-aware reader.
 */
export type AgentBearerTokenEntry =
  | Omit<AgentBearerToken, "expiresAt">
  | (Omit<AgentBearerToken, "expiresAt"> & { expiresAt?: string });

export const AgentBearerTokensSchema = z
  .array(AgentBearerTokenSchema)
  .refine((entries) => new Set(entries.map((e) => e.name)).size === entries.length, {
    message: "token names must be unique",
  })
  .refine((entries) => new Set(entries.map((e) => e.tokenHash)).size === entries.length, {
    message: "token hashes must be unique",
  });
export type AgentBearerTokens = z.infer<typeof AgentBearerTokensSchema>;

const executionPort = z.number().int().min(1).max(65535);

export const ExecutionAdmissionSchema = z
  .array(
    z.strictObject({
      name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      foregroundPorts: z.array(executionPort).min(1),
      backgroundPorts: z.array(executionPort).min(1),
      foregroundConcurrency: z.number().int().min(1).max(64),
      maxQueued: z.number().int().min(1).max(256),
      maxQueuedBytes: z.number().int().min(1).max(134_217_728),
      maxPerPrincipal: z.number().int().min(2).max(320),
      maxQueueWaitMs: z.number().int().min(1).max(120_000),
      starvationBoundMs: z.number().int().min(0).max(120_000),
      maxCompletionTokens: z.number().int().positive().max(16_777_216).optional(),
      maxContextTokens: z.number().int().positive().max(16_777_216).optional(),
      cancelDetachedLlamaCppStreams: z.boolean().optional(),
      autoUnfence: z
        .strictObject({
          idleReads: z.number().int().min(1).max(16),
          intervalMs: z.number().int().min(1).max(60_000),
        })
        .optional(),
    }),
  )
  .max(16)
  .refine(
    (groups) => {
      const ports = groups.flatMap((group) => [...group.foregroundPorts, ...group.backgroundPorts]);
      return (
        new Set(groups.map((group) => group.name)).size === groups.length &&
        new Set(ports).size === ports.length
      );
    },
    { message: "execution admission group names and engine ports must be unique" },
  );

export type ExecutionAdmissionConfig = z.infer<typeof ExecutionAdmissionSchema>;

export const ManagedColdModelRunsSchema = z
  .array(
    z.strictObject({
      workload: z.string().regex(/^[a-z0-9][-a-z0-9]{0,62}$/),
      sha256: z.string().regex(SHA256_HEX),
      maxArtifactBytes: z.number().int().positive(),
      chatInputTokens: z
        .strictObject({
          binarySha256: z.string().regex(SHA256_HEX),
          maxBinaryBytes: z.number().int().positive(),
          ingress: z.enum(["local", "peer"]).optional(),
          functionTools: z.literal(true).optional(),
        })
        .optional(),
    }),
  )
  .refine((entries) => new Set(entries.map(({ workload }) => workload)).size === entries.length, {
    message: "managed cold workloads must be unique",
  });
export type ManagedColdModelRuns = z.infer<typeof ManagedColdModelRunsSchema>;

const peerColdModelId = z
  .string()
  .min(1)
  .max(512)
  .refine((id) => id.trim() === id && !id.includes("*"), { message: "expected an exact model ID" });

const peerColdCredentialModels = z
  .array(peerColdModelId)
  .min(1)
  .refine((models) => new Set(models).size === models.length, {
    message: "peer cold model IDs must be unique within a binding",
  });

const managedPeerColdCredentials = z
  .array(
    z
      .strictObject({
        name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
        tokenHash: z.string().regex(SHA256_HEX),
        models: peerColdCredentialModels,
        chatModels: peerColdCredentialModels.optional(),
        toolChatModels: peerColdCredentialModels.optional(),
      })
      .refine(
        ({ models, chatModels, toolChatModels }) =>
          chatModels?.some((model) => !models.includes(model)) !== true &&
          toolChatModels?.some((model) => chatModels?.includes(model) !== true) !== true,
        {
          message:
            "peer cold tool aliases must be in the chat scope and chat aliases in the model scope",
        },
      ),
  )
  .refine((entries) => new Set(entries.map(({ name }) => name)).size === entries.length, {
    message: "peer cold credential names must be unique",
  })
  .refine((entries) => new Set(entries.map(({ tokenHash }) => tokenHash)).size === entries.length, {
    message: "peer cold credential hashes must be unique",
  });

const PeerColdGatewayCredentialRefSchema = z
  .string()
  .regex(/^(?:env:[a-zA-Z_]\w*|file:\/[^\r\n]+|keychain:[^/\r\n]+\/[^\r\n]+)$/);

export const PeerColdGatewayConfigSchema = z
  .strictObject({
    version: z.literal(1),
    models: z.array(z.string().regex(/^[^\s*?]+$/)).min(1),
    peers: z
      .array(
        z.strictObject({
          node: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
          credentialRef: PeerColdGatewayCredentialRefSchema,
        }),
      )
      .min(1),
    countedChat: z
      .array(
        z.strictObject({
          ownerNodeId: z.string(),
          model: peerColdModelId,
          functionTools: z.literal(true).optional(),
        }),
      )
      .min(1)
      .optional(),
  })
  .refine(
    ({ models, peers }) =>
      new Set(models).size === models.length &&
      new Set(peers.map(({ node }) => node)).size === peers.length &&
      new Set(peers.map(({ credentialRef }) => credentialRef)).size === peers.length,
    { message: "peer cold gateway model IDs, nodes and credential refs must each be unique" },
  )
  .refine(
    ({ models, peers, countedChat }) =>
      countedChat === undefined ||
      (new Set(countedChat.map(({ model }) => model)).size === countedChat.length &&
        countedChat.every(
          ({ ownerNodeId, model }) =>
            models.includes(model) && peers.some(({ node }) => node === ownerNodeId),
        )),
    { message: "counted chat requires one declared owner per exact configured model ID" },
  );

export type PeerColdGatewayConfig = z.infer<typeof PeerColdGatewayConfigSchema>;

export const AgentConfigSchema = z.object({
  apiVersion: z.literal("llamactl/v1"),
  kind: z.literal("AgentConfig"),
  nodeName: z.string().optional(),
  bindHost: z.string().default("127.0.0.1"),
  port: z.number().int().min(0).max(65535).default(7843),
  certPath: z.string(),
  keyPath: z.string(),
  tokenHash: z.string().regex(SHA256_HEX),
  fingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  /**
   * #211: the host remote clients dial, as last recorded. `agent status`
   * checks cert SAN coverage of it when no --host is passed. `agent init`
   * records its --host (default 127.0.0.1). `rotate-token` and
   * `rotate-cert` record it only when an explicit, non-empty --host is
   * passed; without --host they keep the previously recorded value, even
   * though the bootstrap URL they emit uses the default host, and an empty
   * --host is refused. Absent on agent.yaml written before #211. An invalid
   * value (not a string, or empty) is dropped as undefined on load; it never
   * fails the load, and the load never rewrites the file.
   */
  advertisedHost: z.string().min(1).optional().catch(undefined),
  /**
   * The optional worker-RPC block, opaque here so a malformed one never
   * stops the agent, its token rotation or its status: only its reader
   * validates it, and an invalid block is not advertised. Re-saves write
   * it back as it was read.
   */
  workerRpc: z.unknown().optional(),
  managedPeerColdGateway: z.unknown().optional(),
  unmanagedPeerInventory: z.boolean().optional().catch(undefined),
  executionAdmission: ExecutionAdmissionSchema.optional(),
  declaredModelScope: z.literal("managed-cold-workloads").optional(),
  managedColdModelRuns: ManagedColdModelRunsSchema.optional(),
  managedPeerColdCredentials: managedPeerColdCredentials.optional(),
  /** Central's relay-only credentials; opaque here for the same reason. */
  workerRpcRelay: z.unknown().optional(),
  /**
   * The named operator bearer tokens (#218), opaque here like workerRpc:
   * only its reader validates it, an invalid block is ignored (the
   * primary bearer keeps authenticating), and re-saves write it back as
   * it was read.
   */
  bearerTokens: z.unknown().optional(),
  /**
   * The optional sandbox block stays opaque here so a malformed block
   * never stops the agent, its token rotation or its status. Only
   * sandboxConfigReader validates it, and re-saves preserve its source.
   */
  sandbox: z.unknown().optional(),
});

export type AgentConfig = z.infer<typeof AgentConfigSchema>;

// An invalid edit to the startup-only peer block must not revoke live operator or Worker RPC tokens.
const LiveCredentialConfigSchema = AgentConfigSchema.omit({ managedPeerColdCredentials: true });

/** The blocks only their readers validate; a re-save keeps their source text. */
const OPAQUE_BLOCKS = [
  "workerRpc",
  "workerRpcRelay",
  "bearerTokens",
  "managedPeerColdGateway",
  "sandbox",
] as const;

interface BlockSource {
  /** The block's value as read, to tell an unchanged block from an edited one. */
  json: string;
  /** The block's source text, key included. */
  text: string;
}

/** Each file's opaque blocks as last loaded, keyed by path. */
const loadedBlocks = new Map<string, Map<string, BlockSource>>();

export function defaultAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = nonEmpty(env["LLAMACTL_AGENT_DIR"]);
  if (override) return override;
  const base = llamactlHome(env);
  return base;
}

export function defaultAgentConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(defaultAgentDir(env), "agent.yaml");
}

/** The source span of a top-level `key: value` pair, from the key to the value's end. */
function pairSpan(pair: { key: unknown; value: unknown }): [string, number, number] | null {
  if (!isScalar(pair.key) || typeof pair.key.value !== "string") return null;
  const keyRange = pair.key.range;
  const valueRange = isNode(pair.value) ? pair.value.range : undefined;
  if (!keyRange || !valueRange) return null;
  return [pair.key.value, keyRange[0], valueRange[2]];
}

function blockSources(raw: string, value: unknown): Map<string, BlockSource> {
  const out = new Map<string, BlockSource>();
  const doc = parseDocument(raw);
  if (!isMap(doc.contents) || typeof value !== "object" || value === null) return out;
  for (const pair of doc.contents.items) {
    const span = pairSpan(pair);
    if (span === null || !(OPAQUE_BLOCKS as readonly string[]).includes(span[0])) continue;
    const [key, start, end] = span;
    const json = JSON.stringify((value as Record<string, unknown>)[key]) as string | undefined;
    if (json === undefined) continue;
    const text = raw.slice(start, end);
    const preserved = key === "sandbox" ? text : text.trimEnd();
    out.set(key, { json, text: preserved.endsWith("\n") ? preserved : `${preserved}\n` });
  }
  return out;
}

export function loadAgentConfig(path: string = defaultAgentConfigPath()): AgentConfig {
  if (!existsSync(path)) {
    throw new Error(`agent config not found at ${path} — run 'llamactl agent init' first`);
  }
  const raw = readFileSync(path, "utf8");
  const parsed = parseYaml(raw) as unknown;
  const config = AgentConfigSchema.parse(parsed);
  loadedBlocks.set(path, blockSources(raw, parsed));
  return config;
}

function sameValues(a: unknown, b: Record<string, unknown>): boolean {
  if (typeof a !== "object" || a === null) return false;
  const read = a as Record<string, unknown>;
  const keys = new Set([...Object.keys(read), ...Object.keys(b)]);
  return [...keys].every(
    (key) =>
      (JSON.stringify(read[key]) as string | undefined) ===
      (JSON.stringify(b[key]) as string | undefined),
  );
}

/**
 * The YAML to write: an opaque block unchanged since it was loaded from
 * this file is written back as its source text, byte for byte, as long as
 * the result reads as the same config.
 */
function serialize(config: AgentConfig, path: string): string {
  const plain = stringifyYaml(config);
  const sources = loadedBlocks.get(path);
  if (sources === undefined) return plain;
  const rest: Record<string, unknown> = { ...config };
  const kept: string[] = [];
  for (const key of OPAQUE_BLOCKS) {
    const source = sources.get(key);
    const json = JSON.stringify(rest[key]) as string | undefined;
    if (source === undefined || json !== source.json) continue;
    Reflect.deleteProperty(rest, key);
    kept.push(source.text);
  }
  if (kept.length === 0) return plain;
  const spliced = `${stringifyYaml(rest)}${kept.join("")}`;
  try {
    return sameValues(parseYaml(spliced), config) ? spliced : plain;
  } catch {
    return plain;
  }
}

const TMP_WRITE_ATTEMPTS = 5;

function isExistError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "EEXIST";
}

/**
 * One exclusive write-and-rename attempt. Returns null on success, the
 * EEXIST error when the tmp path was already taken, and throws anything
 * else; only a tmp this attempt created is ever unlinked.
 */
function exclusiveWriteAttempt(tmp: string, contents: string, path: string): Error | null {
  let created = false;
  try {
    writeFileSync(tmp, contents, { encoding: "utf8", flag: "wx", mode: 0o600 });
    created = true;
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // best-effort
    }
    renameSync(tmp, path);
    return null;
  } catch (err) {
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {
        // the rename may have consumed it
      }
    }
    if (isExistError(err)) return err as Error;
    throw err;
  }
}

/**
 * Writes `contents` at `path` through an exclusive 0600 tmp in the same dir
 * + a rename, so the file is never readable under the umask mid-write and a
 * concurrent reader sees either the old or the new version, never a partial
 * one. The tmp is created exclusively ('wx'): a truncating open on a path an
 * attacker pre-planted as a symlink would write through it to the link's
 * target, so on EEXIST we retry under a fresh suffix and never touch,
 * and never unlink, an entry this call did not create.
 */
function exclusiveWrite(path: string, contents: string): void {
  const dir = dirname(path);
  const prefix = `.${path.slice(dir.length + 1)}.tmp-${String(process.pid)}-`;
  let lastCollision: Error | null = null;
  for (let attempt = 0; attempt < TMP_WRITE_ATTEMPTS; attempt++) {
    const tmp = join(dir, `${prefix}${Math.random().toString(36).slice(2)}`);
    lastCollision = exclusiveWriteAttempt(tmp, contents, path);
    if (lastCollision === null) return;
  }
  throw new Error(
    `could not create a temp file next to ${path}: ${String(TMP_WRITE_ATTEMPTS)} attempts all collided with an existing entry`,
    { cause: lastCollision },
  );
}

/** Writes agent.yaml through {@link exclusiveWrite}, creating its parent dir. */
export function saveAgentConfig(
  config: AgentConfig,
  path: string = defaultAgentConfigPath(),
): void {
  AgentConfigSchema.parse(config);
  mkdirSync(dirname(path), { recursive: true });
  exclusiveWrite(path, serialize(config, path));
}

function warnIgnored(path: string, block: string, reason: string): void {
  process.stderr.write(`[agent] ${path}: ignoring the ${block} block (${reason})\n`);
}

/** Whether `block` sets `key` at all; the leniently parsed share reads the same whether invalid or unset. */
function setsKey(block: unknown, key: string): boolean {
  return typeof block === "object" && block !== null && key in block;
}

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return "invalid";
  const at = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${at}${issue.message}`;
}

/**
 * A reader of one agent.yaml block that re-reads the file only when it
 * changed: the same inode, size, mtime and ctime reuse the last result,
 * so a request costs one stat and a rotation still applies to the next
 * request without a restart. A file that is missing or does not parse
 * yields undefined.
 */
function agentYamlBlockReader<T>(
  path: string,
  select: (config: AgentConfig, raw: unknown) => T | undefined,
): () => T | undefined {
  let stamp: string | null = null;
  let value: T | undefined;
  return () => {
    let next: string;
    try {
      const stat = statSync(path);
      next = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
    } catch {
      stamp = null;
      return undefined;
    }
    if (next === stamp) return value;
    stamp = next;
    try {
      const raw: unknown = parseYaml(readFileSync(path, "utf8"));
      value = select(LiveCredentialConfigSchema.parse(raw), raw);
    } catch {
      value = undefined;
    }
    return value;
  };
}

export function otherCredentialHashes(config: AgentConfig, raw: unknown): string[] {
  const bearers = AgentBearerTokensSchema.safeParse(config.bearerTokens);
  const worker = AgentWorkerRpcSchema.safeParse(config.workerRpc);
  const workerHashes: string[] = [];
  if (worker.success) {
    for (const { tokenHash, tunnelKey } of worker.data.serviceCredentials) {
      workerHashes.push(tokenHash);
      if (tunnelKey !== undefined) workerHashes.push(tunnelKey);
    }
  }
  const relay = AgentWorkerRpcRelaySchema.safeParse(config.workerRpcRelay);
  // The live schema strips this startup-only block so malformed edits cannot revoke other credentials.
  const peerBlock = raw as { managedPeerColdCredentials?: unknown };
  const peers = managedPeerColdCredentials.safeParse(peerBlock.managedPeerColdCredentials);
  return [
    config.tokenHash,
    ...(bearers.success ? bearers.data.map(({ tokenHash }) => tokenHash) : []),
    ...workerHashes,
    ...(relay.success ? relay.data.tokenHashes : []),
    ...(peers.success ? peers.data.map(({ tokenHash }) => tokenHash) : []),
  ];
}

/**
 * Reads agent.yaml's sandbox block like sandboxConfigReader, but yields undefined unless the file
 * parses and holds a sandbox block that is accepted. A caller can then tell a block that sets
 * `enabled: false` apart from a missing file, a syntax error or an ignored block, which the
 * settings reader all reports as disabled.
 */
export function sandboxBlockReader(
  path: string = defaultAgentConfigPath(),
): () => SandboxSettings | undefined {
  return agentYamlBlockReader(path, (config, raw) => {
    if (config.sandbox === undefined) return undefined;
    const { settings, warning } = resolveSandboxBlock(
      config.sandbox,
      otherCredentialHashes(config, raw),
    );
    if (warning === undefined) return settings;
    warnIgnored(path, "sandbox", warning);
    return undefined;
  });
}

export function sandboxConfigReader(
  path: string = defaultAgentConfigPath(),
): () => SandboxSettings {
  const read = sandboxBlockReader(path);
  return () => read() ?? { enabled: false };
}

export function peerColdGatewayConfigReader(
  path: string,
  nodeName: string,
): () => PeerColdGatewayConfig | undefined {
  return agentYamlBlockReader(path, (config) => {
    if (config.nodeName !== nodeName) return undefined;
    const parsed = PeerColdGatewayConfigSchema.safeParse(config.managedPeerColdGateway);
    return parsed.success ? parsed.data : undefined;
  });
}

/**
 * Reads agent.yaml's worker-RPC block, re-reading the file whenever it
 * changes, so a rotated or revoked credential, or a stopped
 * advertisement, applies to the next request without a restart. A block
 * that does not validate, or that binds the operator bearer's hash as a
 * service credential, or whose credential also appears in the sibling
 * workerRpcRelay block, is ignored with a warning: nothing is advertised
 * and no credential is accepted, while the agent itself runs on.
 */
export function workerRpcSettingsReader(
  path: string = defaultAgentConfigPath(),
): () => AgentWorkerRpc | undefined {
  return agentYamlBlockReader(path, (config) => {
    if (config.workerRpc === undefined) return undefined;
    const parsed = AgentWorkerRpcSchema.safeParse(config.workerRpc);
    if (!parsed.success) {
      warnIgnored(path, "workerRpc", firstIssue(parsed.error));
      return undefined;
    }
    if (parsed.data.serviceCredentials.some((b) => b.tokenHash === config.tokenHash)) {
      warnIgnored(path, "workerRpc", "a service credential reuses the operator bearer's hash");
      return undefined;
    }
    const relay = AgentWorkerRpcRelaySchema.safeParse(config.workerRpcRelay);
    const relayHashes = relay.success ? relay.data.tokenHashes : [];
    if (parsed.data.serviceCredentials.some((b) => relayHashes.includes(b.tokenHash))) {
      warnIgnored(path, "workerRpc", "a service credential is also a relay-only credential");
      return undefined;
    }
    // Last, so a block ignored whole is not first told its default share applies.
    if (
      parsed.data.maxActiveAttemptsPerOwner === undefined &&
      setsKey(config.workerRpc, "maxActiveAttemptsPerOwner")
    ) {
      process.stderr.write(
        `[agent] ${path}: ignoring workerRpc.maxActiveAttemptsPerOwner (not a positive integer); the default share applies\n`,
      );
    }
    return parsed.data;
  });
}

/**
 * Reads central's relay-only credentials from agent.yaml, re-reading the
 * file whenever it changes. A block that does not validate, or that lists
 * the operator bearer's own hash, or whose credential also appears in the
 * sibling workerRpc block as a service credential, is ignored with a
 * warning: no relay-only credential is accepted, while the operator bearer
 * relays as before.
 */
export function workerRpcRelayReader(
  path: string = defaultAgentConfigPath(),
): () => AgentWorkerRpcRelay | undefined {
  return agentYamlBlockReader(path, (config) => {
    if (config.workerRpcRelay === undefined) return undefined;
    const parsed = AgentWorkerRpcRelaySchema.safeParse(config.workerRpcRelay);
    if (!parsed.success) {
      warnIgnored(path, "workerRpcRelay", firstIssue(parsed.error));
      return undefined;
    }
    if (parsed.data.tokenHashes.includes(config.tokenHash)) {
      warnIgnored(path, "workerRpcRelay", "a relay credential reuses the operator bearer's hash");
      return undefined;
    }
    const worker = AgentWorkerRpcSchema.safeParse(config.workerRpc);
    const serviceHashes = worker.success
      ? worker.data.serviceCredentials.map((b) => b.tokenHash)
      : [];
    if (parsed.data.tokenHashes.some((hash) => serviceHashes.includes(hash))) {
      warnIgnored(path, "workerRpcRelay", "a relay credential is also a service credential");
      return undefined;
    }
    return parsed.data;
  });
}

/**
 * Reads agent.yaml's named operator bearer tokens (#218), re-reading the
 * file whenever it changes, so an added or revoked token applies to the
 * next request without a restart. A block that does not validate, or
 * whose hash also appears in the sibling workerRpc or workerRpcRelay
 * block, is ignored with a warning: only the primary bearer
 * authenticates, while the agent itself runs on. A legacy entry named
 * 'default' is accepted, with one warning per reader recommending a
 * rename (see {@link PRIMARY_BEARER_NAME}).
 *
 * An entry whose `expiresAt` has passed stops authenticating with no
 * restart and no file change: the expiry is re-checked on every call (the
 * file is only re-parsed when it changes), against `now` so a caller can
 * inject a clock.
 */
export function bearerTokensReader(
  path: string = defaultAgentConfigPath(),
  now: () => number = Date.now,
): () => AgentBearerTokenEntry[] | undefined {
  let warnedLegacyDefault = false;
  const read = agentYamlBlockReader(path, (config) => {
    if (config.bearerTokens === undefined) return undefined;
    const parsed = AgentBearerTokensSchema.safeParse(config.bearerTokens);
    if (!parsed.success) {
      warnIgnored(path, "bearerTokens", firstIssue(parsed.error));
      return undefined;
    }
    const worker = AgentWorkerRpcSchema.safeParse(config.workerRpc);
    const serviceHashes = worker.success
      ? worker.data.serviceCredentials.map((b) => b.tokenHash)
      : [];
    const relay = AgentWorkerRpcRelaySchema.safeParse(config.workerRpcRelay);
    const relayHashes = relay.success ? relay.data.tokenHashes : [];
    if (
      parsed.data.some(
        (e) => serviceHashes.includes(e.tokenHash) || relayHashes.includes(e.tokenHash),
      )
    ) {
      warnIgnored(path, "bearerTokens", "a bearer token hash is also a worker-RPC credential");
      return undefined;
    }
    if (!warnedLegacyDefault && parsed.data.some((e) => e.name === PRIMARY_BEARER_NAME)) {
      warnedLegacyDefault = true;
      process.stderr.write(legacyDefaultBearerWarning(path));
    }
    return parsed.data;
  });
  return () => {
    const entries = read();
    if (entries === undefined) return undefined;
    const t = now();
    return entries.filter((e) => e.expiresAt === undefined || Date.parse(e.expiresAt) > t);
  };
}

/**
 * The file beside agent.yaml holding when each bearer audit label was last
 * seen (#218). It carries labels and times only — never a token or a hash —
 * so it is 0600 for the same reason agent.yaml is: it tells an attacker
 * which tokens are live.
 */
export const BEARER_LAST_USED_FILE = "bearer-last-used.json";

export function bearerLastUsedPath(agentDir: string): string {
  return join(agentDir, BEARER_LAST_USED_FILE);
}

/** Audit label -> ISO-8601 time of the last request that bearer admitted. */
export type BearerLastUsed = Record<string, string>;

/** Whether `label` is a name the last-used store may key on. */
function isBearerLastUsedLabel(label: string): boolean {
  return (
    label === PRIMARY_BEARER_NAME ||
    label === LEGACY_DEFAULT_BEARER_LABEL ||
    BEARER_TOKEN_NAME.test(label)
  );
}

/**
 * The persisted last-used map, or {} for a file that is missing, unreadable,
 * not JSON or not an object: last use is a convenience, so a damaged store
 * is ignored rather than failing `agent token list` or the agent's boot.
 * Labels outside {@link namedBearerAuditLabel}'s range and values that are
 * not a parseable time are dropped, so a hand-edited file cannot inject a
 * metric label.
 */
export function readBearerLastUsed(path: string): BearerLastUsed {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: BearerLastUsed = {};
  for (const [label, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isBearerLastUsedLabel(label)) continue;
    if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) continue;
    out[label] = value;
  }
  return out;
}

/** Whether the two maps hold exactly the same label -> time pairs. */
function sameBearerLastUsed(a: BearerLastUsed, b: BearerLastUsed): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const label of keys) if (a[label] !== b[label]) return false;
  return true;
}

/**
 * Rewrites the last-used store as `update(current)`, for `agent token
 * rename`/`revoke` to carry a label and prune dead ones (#218). A result
 * equal to what is on disk writes nothing, so a store that was never created
 * stays uncreated. A write uses the same exclusive tmp + rename as the
 * recorder (0600, never through a pre-planted symlink) and a failure throws:
 * the caller has already changed agent.yaml, so it reports one line naming
 * the path and still exits 0.
 *
 * The race is narrow: the recorder keeps a use in memory until its next
 * flush, so a use of the old name recorded inside that throttle window just
 * before a rename or revoke can be rewritten once and is collected by the
 * next revoke or rename.
 */
export function updateBearerLastUsed(
  path: string,
  update: (current: BearerLastUsed) => BearerLastUsed,
): void {
  const current = readBearerLastUsed(path);
  const next = update(current);
  if (sameBearerLastUsed(current, next)) return;
  exclusiveWrite(path, `${JSON.stringify(next)}\n`);
}

export interface BearerLastUsedRecorder {
  record(label: string): void;
  snapshot(): BearerLastUsed;
}

/**
 * The last-used store the running agent writes (#218): every admitted
 * bearer label is kept in memory and persisted at 0600 beside agent.yaml,
 * so a restart does not forget when a token was last seen. A label is
 * written on its first use and then at most once per `flushIntervalMs`, so
 * a busy agent rewrites the file on a minute cadence per token, not per
 * request.
 *
 * Persistence is best-effort: a failed write is one stderr line naming the
 * path (never a token, a hash or the map) and is retried no sooner than
 * `flushIntervalMs` later, so a read-only or unwritable dir cannot flood
 * the log or throw into a request. It reuses {@link exclusiveWrite} so a tmp
 * an attacker pre-planted as a symlink is never written through.
 *
 * A flush merges into what is on disk rather than replacing it, and writes
 * only the labels recorded since the last successful flush: `agent token
 * rename` and `revoke` rewrite the store while the agent runs, so flushing
 * the whole memory map would resurrect a label the CLI just dropped.
 */
export function bearerLastUsedRecorder(
  path: string,
  opts: { now?: () => number; flushIntervalMs?: number } = {},
): BearerLastUsedRecorder {
  const now = opts.now ?? Date.now;
  const flushIntervalMs = opts.flushIntervalMs ?? 60_000;
  const memory: BearerLastUsed = readBearerLastUsed(path);
  const pending = new Set<string>();
  const persisted: BearerLastUsed = { ...memory };
  let lastFailure = Number.NEGATIVE_INFINITY;

  const flush = (): void => {
    const merged: BearerLastUsed = { ...readBearerLastUsed(path) };
    for (const label of pending) {
      const at = memory[label];
      if (at !== undefined) merged[label] = at;
    }
    exclusiveWrite(path, `${JSON.stringify(merged)}\n`);
    for (const label of pending) {
      const at = memory[label];
      if (at !== undefined) persisted[label] = at;
    }
    pending.clear();
  };

  return {
    record(label: string): void {
      if (!isBearerLastUsedLabel(label)) return;
      const t = now();
      memory[label] = new Date(t).toISOString();
      pending.add(label);
      const written = persisted[label];
      const stale = written === undefined || t - Date.parse(written) >= flushIntervalMs;
      if (!stale || t - lastFailure < flushIntervalMs) return;
      try {
        flush();
      } catch (err) {
        lastFailure = t;
        const reason =
          (err as NodeJS.ErrnoException).code ??
          ((err as Error).message === "" ? "unknown error" : (err as Error).message);
        process.stderr.write(`[agent] could not persist bearer last use to ${path}: ${reason}\n`);
      }
    },
    snapshot(): BearerLastUsed {
      return { ...memory };
    },
  };
}

export interface BootstrapBlob {
  url: string;
  fingerprint: string;
  token: string;
  certificate: string; // PEM — required by Bun's fetch to trust the self-signed cert
}

export function encodeBootstrap(blob: BootstrapBlob): string {
  return Buffer.from(JSON.stringify(blob), "utf8").toString("base64url");
}

export function decodeBootstrap(encoded: string): BootstrapBlob {
  const raw = Buffer.from(encoded, "base64url").toString("utf8");
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (typeof parsed["url"] !== "string") throw new Error("bootstrap: missing url");
  if (typeof parsed["fingerprint"] !== "string") throw new Error("bootstrap: missing fingerprint");
  if (typeof parsed["token"] !== "string") throw new Error("bootstrap: missing token");
  if (typeof parsed["certificate"] !== "string") throw new Error("bootstrap: missing certificate");
  return {
    url: parsed["url"],
    fingerprint: parsed["fingerprint"],
    token: parsed["token"],
    certificate: parsed["certificate"],
  };
}
