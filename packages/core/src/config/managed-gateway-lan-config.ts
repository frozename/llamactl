// LAN ingress configuration for the managed-profile demand gateway (#1680 P1).
// The listener reads this file once at startup and hot-reloads the client
// blocks on change; socket settings (listen, port, tls) are fixed per run.
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "../safe-fs.js";

const aliasSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "Expected a binding alias");
const absolutePath = z
  .string()
  .refine((value) => value.startsWith("/"), "Expected an absolute path");
const tokenHashSchema = z.string().regex(/^[0-9a-f]{64}$/, "Expected a hex token hash");

// These ports belong to other llamactl listeners; a LAN bind on one of them
// would break the fleet (agent :7843, mDNS/relay and the loopback fallbacks).
const RESERVED_PORTS = new Set([7944, 7947, 7843, 17951, 17953, 17967]);
const WILDCARD_V4 = "0.0.0.0";
const WILDCARD_V6 = "::";

function isLiteralIp(value: string): boolean {
  return z.ipv4().safeParse(value).success || z.ipv6().safeParse(value).success;
}

const lanClientSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Expected a client id"),
    tokenHash: tokenHashSchema,
    models: z.array(aliasSchema).min(1).max(32),
    // Only these aliases may trigger on-demand activation; every other
    // allowed alias stays resident-only (D2 amendment).
    activateModels: z.array(aliasSchema).max(32).default([]),
    // Absent means never revert to the default profile after a switch.
    idleRevertMs: z.int().min(60_000).max(86_400_000).optional(),
    routes: z.array(z.enum(["chat.completions", "models"])).min(1),
    maxInFlight: z.int().min(1).max(8),
    disabled: z.boolean().optional(),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .refine((client) => client.activateModels.every((model) => client.models.includes(model)), {
    message: "activateModels must be a subset of models",
    path: ["activateModels"],
  });

export const ManagedGatewayLanConfigSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    listen: z.string(),
    allowWildcard: z.literal(true).optional(),
    port: z
      .int()
      .min(1024)
      .max(65535)
      .refine(
        (port) => !RESERVED_PORTS.has(port),
        "Expected a port that does not collide with a llamactl listener",
      ),
    tls: z.union([
      z.strictObject({ certFile: absolutePath, keyFile: absolutePath }),
      z.strictObject({ plaintext: z.literal(true) }),
    ]),
    allowFrom: z
      .array(z.union([z.cidrv4(), z.cidrv6()]))
      .min(1)
      .max(32),
    maxBodyBytes: z
      .int()
      .min(1024)
      .max(4 * 1024 * 1024)
      .default(4 * 1024 * 1024),
    maxInFlightTotal: z.int().min(1).max(16).default(4),
    requestTimeoutSec: z.int().min(30).max(960).default(960),
    aliasCaps: z.record(aliasSchema, z.int().min(1).max(8)),
    audit: z.strictObject({
      file: absolutePath,
      maxBytes: z.int().default(64 * 1024 * 1024),
      keep: z.int().max(5).default(2),
    }),
    clients: z.array(lanClientSchema).max(64),
  })
  .superRefine((config, ctx) => {
    refineListen(config, ctx);
    refineClientUniqueness(config, ctx);
    refineAliasCoverage(config, ctx);
  });

function refineListen(
  config: Pick<ManagedGatewayLanConfig, "listen" | "allowWildcard">,
  ctx: z.RefinementCtx,
): void {
  if (!isLiteralIp(config.listen)) {
    ctx.addIssue({
      code: "custom",
      message: "listen must be a literal IPv4 or IPv6 address, not a hostname",
      path: ["listen"],
    });
  } else if (
    (config.listen === WILDCARD_V4 || config.listen === WILDCARD_V6) &&
    config.allowWildcard !== true
  ) {
    ctx.addIssue({
      code: "custom",
      message: "a wildcard bind requires allowWildcard: true",
      path: ["listen"],
    });
  }
}

function refineClientUniqueness(
  config: Pick<ManagedGatewayLanConfig, "clients">,
  ctx: z.RefinementCtx,
): void {
  const ids = new Set<string>();
  const hashes = new Set<string>();
  for (const client of config.clients) {
    if (ids.has(client.id)) {
      ctx.addIssue({
        code: "custom",
        message: `duplicate client id "${client.id}"`,
        path: ["clients"],
      });
    }
    ids.add(client.id);
    if (hashes.has(client.tokenHash)) {
      ctx.addIssue({ code: "custom", message: "duplicate client token hash", path: ["clients"] });
    }
    hashes.add(client.tokenHash);
  }
}

function refineAliasCoverage(
  config: Pick<ManagedGatewayLanConfig, "aliasCaps" | "maxInFlightTotal" | "clients">,
  ctx: z.RefinementCtx,
): void {
  for (const [name, cap] of Object.entries(config.aliasCaps)) {
    if (cap > config.maxInFlightTotal) {
      ctx.addIssue({
        code: "custom",
        message: `alias cap for "${name}" exceeds maxInFlightTotal`,
        path: ["aliasCaps", name],
      });
    }
  }
  for (const [index, client] of config.clients.entries()) {
    for (const model of client.models) {
      if (config.aliasCaps[model] === undefined) {
        ctx.addIssue({
          code: "custom",
          message: `alias "${model}" has no aliasCaps entry`,
          path: ["clients", index, "models"],
        });
      }
    }
  }
}

export type ManagedGatewayLanConfig = z.infer<typeof ManagedGatewayLanConfigSchema>;

export interface ManagedGatewayLanConfigDeps {
  /** Hashes of agent, sandbox and relay credentials; a LAN hash must not collide. */
  otherCredentialHashes: readonly string[];
  /** Aliases mapped to bindings on this gateway; every allowed alias must be one. */
  bindingAliases: readonly string[];
}

export type LanConfigReadResult =
  | { ok: true; config: ManagedGatewayLanConfig; plaintextWarning: boolean }
  | { ok: false; code: string; detail: string };

function redact(text: string, hashes: readonly string[]): string {
  let out = text;
  for (const hash of hashes) {
    out = out.replaceAll(hash, "[redacted]");
  }
  return out;
}

function firstIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return "the LAN configuration is invalid";
  const at = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${at}${issue.message}`;
}

// Same shape as the included-relay check: a regular file, owned by the
// current uid, never group- or world-writable. lstat rejects symlinks.
function fileSafetyFailure(path: string, label: string): LanConfigReadResult | undefined {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return {
      ok: false,
      code: "lan_config_unreadable",
      detail: `${label} is missing or not readable`,
    };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return {
      ok: false,
      code: "lan_config_unreadable",
      detail: `${label} must be a regular file, not a symlink`,
    };
  }
  const uid = process.getuid?.();
  if ((uid !== undefined && stat.uid !== uid) || (stat.mode & 0o022) !== 0) {
    return {
      ok: false,
      code: "lan_config_unsafe",
      detail: `${label} must be owned by the current user and not group- or world-writable`,
    };
  }
  return undefined;
}

function keySafetyFailure(path: string): LanConfigReadResult | undefined {
  const failure = fileSafetyFailure(path, "the TLS key file");
  if (failure !== undefined) return failure;
  try {
    if ((lstatSync(path).mode & 0o777) !== 0o600) {
      return {
        ok: false,
        code: "lan_config_unsafe",
        detail: "the TLS key file must be mode 0600",
      };
    }
  } catch {
    return { ok: false, code: "lan_config_unreadable", detail: "the TLS key file is not readable" };
  }
  return undefined;
}

function bindingFailure(
  config: ManagedGatewayLanConfig,
  deps: ManagedGatewayLanConfigDeps,
): LanConfigReadResult | undefined {
  const bindings = new Set(deps.bindingAliases);
  for (const client of config.clients) {
    for (const model of client.models) {
      if (!bindings.has(model)) {
        return {
          ok: false,
          code: "lan_config_invalid",
          detail: `client "${client.id}" allows alias "${model}", which is not a mapped binding`,
        };
      }
    }
  }
  return undefined;
}

function collisionFailure(
  config: ManagedGatewayLanConfig,
  deps: ManagedGatewayLanConfigDeps,
): LanConfigReadResult | undefined {
  const others = new Set(deps.otherCredentialHashes);
  if (!config.clients.some((client) => others.has(client.tokenHash))) return undefined;
  return {
    ok: false,
    code: "lan_credential_collision",
    detail: "a LAN client token hash is also another credential",
  };
}

function tlsFileFailure(config: ManagedGatewayLanConfig): LanConfigReadResult | undefined {
  if ("plaintext" in config.tls) return undefined;
  return (
    fileSafetyFailure(config.tls.certFile, "the TLS certificate file") ??
    keySafetyFailure(config.tls.keyFile)
  );
}

/**
 * Read and validate the LAN config. Never throws: every failure becomes
 * `{ ok: false, code, detail }`, and no detail ever echoes a token hash.
 */
export function readManagedGatewayLanConfig(
  path: string,
  deps: ManagedGatewayLanConfigDeps,
): LanConfigReadResult {
  const configFailure = fileSafetyFailure(path, "the LAN configuration file");
  if (configFailure !== undefined) return configFailure;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {
      ok: false,
      code: "lan_config_invalid",
      detail: "the LAN configuration file is not valid JSON",
    };
  }
  const parsed = ManagedGatewayLanConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: "lan_config_invalid",
      detail: redact(firstIssueMessage(parsed.error), deps.otherCredentialHashes),
    };
  }
  const tlsFailure = tlsFileFailure(parsed.data);
  if (tlsFailure !== undefined) return tlsFailure;
  const bindingIssue = bindingFailure(parsed.data, deps);
  if (bindingIssue !== undefined) return bindingIssue;
  const collision = collisionFailure(parsed.data, deps);
  if (collision !== undefined) return collision;
  return { ok: true, config: parsed.data, plaintextWarning: "plaintext" in parsed.data.tls };
}

/**
 * Atomically replace the config: a sibling tmp file at 0600, fsync, then
 * rename, so a reader never sees a partial file or a wider-mode window.
 */
export function writeManagedGatewayLanConfig(path: string, config: ManagedGatewayLanConfig): void {
  const body = JSON.stringify(ManagedGatewayLanConfigSchema.parse(config), null, 2) + "\n";
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.tmp-${String(process.pid)}-${String(Date.now())}`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeSync(fd, body);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // the descriptor may already be closed; the original error stands
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // the tmp file may not exist; the original error stands
    }
    throw err;
  }
}

export interface LanConfigCache {
  read(): LanConfigReadResult;
}

/**
 * Hot-reload cache for the LAN config (D5): the file is re-read only when
 * (dev, ino, mtimeMs, size) changes. An invalid re-read fails closed with
 * `lan_config_invalid`; the stale config is never served again.
 */
export function createLanConfigCache(
  path: string,
  deps: ManagedGatewayLanConfigDeps,
): LanConfigCache {
  let stamp: string | null = null;
  let cached: LanConfigReadResult | null = null;
  return {
    read(): LanConfigReadResult {
      let next: string;
      try {
        const stat = lstatSync(path);
        next = [String(stat.dev), String(stat.ino), String(stat.mtimeMs), String(stat.size)].join(
          ":",
        );
      } catch {
        stamp = null;
        return {
          ok: false,
          code: "lan_config_invalid",
          detail: "the LAN configuration file is not readable",
        };
      }
      if (next === stamp && cached !== null) return cached;
      stamp = next;
      const result = readManagedGatewayLanConfig(path, deps);
      cached = result.ok
        ? result
        : { ok: false, code: "lan_config_invalid", detail: result.detail };
      return cached;
    },
  };
}
