// LAN ingress configuration for the managed-profile demand gateway (#1680 P1).
// The listener reads this file once at startup and hot-reloads the client
// blocks on change; socket settings (listen, port, tls) are fixed per run.
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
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

/** Config, certificate and key files larger than this are refused unread. */
export const LAN_CONFIG_MAX_FILE_BYTES = 1024 * 1024;

// Platform open flags; O_NOFOLLOW and O_NONBLOCK are absent on some platforms.
const platformFlags = constants as Partial<typeof constants>;
const O_NOFOLLOW = platformFlags.O_NOFOLLOW ?? 0;
const O_NONBLOCK = platformFlags.O_NONBLOCK ?? 0;

function isLiteralIp(value: string): boolean {
  return z.ipv4().safeParse(value).success || z.ipv6().safeParse(value).success;
}

function parseIpv4(text: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (match === null) return null;
  const bytes = match.slice(1).map(Number);
  return bytes.every((byte) => byte <= 255) ? bytes : null;
}

function parseIpv6Groups(part: string): number[] | null {
  if (part === "") return [];
  const groups: number[] = [];
  for (const group of part.split(":")) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    groups.push(Number.parseInt(group, 16));
  }
  return groups;
}

function parseIpv6(text: string): number[] | null {
  let source = text.toLowerCase();
  const lastColon = source.lastIndexOf(":");
  if (lastColon < 0) return null;
  const last = source.slice(lastColon + 1);
  if (last.includes(".")) {
    const v4 = parseIpv4(last);
    if (v4 === null) return null;
    const [a = 0, b = 0, c = 0, d = 0] = v4;
    source = `${source.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = source.split("::");
  if (halves.length > 2) return null;
  const head = parseIpv6Groups(halves[0] ?? "");
  const tail = halves.length === 2 ? parseIpv6Groups(halves[1] ?? "") : [];
  if (head === null || tail === null) return null;
  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...Array.from({ length: missing }, () => 0), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  return groups.flatMap((group) => [group >> 8, group & 0xff]);
}

/** Parse a literal IP into its address bytes (4 or 16), or null. */
function parseIpBytes(text: string): number[] | null {
  return parseIpv4(text) ?? parseIpv6(text);
}

// The IPv4 address embedded in an IPv4-mapped (::ffff:a.b.c.d) or
// IPv4-compatible (::a.b.c.d) IPv6 address, if any.
function embeddedIpv4(bytes: readonly number[]): number[] | null {
  if (bytes.length !== 16) return null;
  if (!bytes.slice(0, 10).every((byte) => byte === 0)) return null;
  const marker = [bytes[10], bytes[11]];
  const mapped = marker[0] === 0xff && marker[1] === 0xff;
  const compatible = marker[0] === 0 && marker[1] === 0;
  return mapped || compatible ? bytes.slice(12) : null;
}

type ListenClass = "unspecified" | "multicast" | "broadcast" | "unicast";

function classifyListenBytes(bytes: readonly number[]): ListenClass {
  if (bytes.every((byte) => byte === 0)) return "unspecified";
  if (bytes.length === 4) {
    const first = bytes[0] ?? 0;
    if (first >= 224 && first <= 239) return "multicast";
    if (bytes.every((byte) => byte === 255)) return "broadcast";
    return "unicast";
  }
  if (bytes[0] === 0xff) return "multicast";
  const v4 = embeddedIpv4(bytes);
  return v4 === null ? "unicast" : classifyListenBytes(v4);
}

const cidrSchema = z.union([z.cidrv4(), z.cidrv6()]);

const lanClientSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Expected a client id"),
    tokenHash: tokenHashSchema,
    models: z.array(aliasSchema).min(1).max(32).refine(isUnique, "Expected unique models"),
    // Only these aliases may trigger on-demand activation; every other
    // allowed alias stays resident-only (D2 amendment).
    activateModels: z
      .array(aliasSchema)
      .max(32)
      .refine(isUnique, "Expected unique activateModels")
      .default([]),
    // Absent means never revert to the default profile after a switch.
    idleRevertMs: z.int().min(60_000).max(86_400_000).optional(),
    routes: z
      .array(z.enum(["chat.completions", "models"]))
      .min(1)
      .refine(isUnique, "Expected unique routes"),
    maxInFlight: z.int().min(1).max(8),
    disabled: z.boolean().optional(),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .refine((client) => client.activateModels.every((model) => client.models.includes(model)), {
    message: "activateModels must be a subset of models",
    path: ["activateModels"],
  });

function isUnique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

// A null-prototype record, so inherited names such as "constructor" never
// read as an alias cap.
function toNullPrototype(record: Record<string, number>): Record<string, number> {
  return Object.assign(Object.create(null) as Record<string, number>, record);
}

export const ManagedGatewayLanConfigSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    listen: z.string(),
    allowWildcard: z.literal(true).optional(),
    // Explicit opt-in for broad allowFrom coverage: any entry the breadth
    // rule refuses (see LAN_ALLOW_FROM_MIN_IPV4_PREFIX), or a list whose
    // entries together cover every IPv4 source.
    allowAnySource: z.literal(true).optional(),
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
    allowFrom: z.array(cidrSchema).min(1).max(32),
    maxBodyBytes: z
      .int()
      .min(1024)
      .max(4 * 1024 * 1024)
      .default(4 * 1024 * 1024),
    maxInFlightTotal: z.int().min(1).max(16).default(4),
    requestTimeoutSec: z.int().min(30).max(960).default(960),
    aliasCaps: z.record(aliasSchema, z.int().min(1).max(8)).transform(toNullPrototype),
    audit: z.strictObject({
      file: absolutePath,
      maxBytes: z
        .int()
        .min(1024)
        .default(64 * 1024 * 1024),
      keep: z.int().min(0).max(5).default(2),
    }),
    clients: z.array(lanClientSchema).max(64),
  })
  .superRefine((config, ctx) => {
    refineListen(config, ctx);
    refineAllowFrom(config, ctx);
    refineClientUniqueness(config, ctx);
    refineAliasCoverage(config, ctx);
  });

function refineListen(
  config: Pick<ManagedGatewayLanConfig, "listen" | "allowWildcard">,
  ctx: z.RefinementCtx,
): void {
  const bytes = isLiteralIp(config.listen) ? parseIpBytes(config.listen) : null;
  if (bytes === null) {
    ctx.addIssue({
      code: "custom",
      message: "listen must be a literal IPv4 or IPv6 address, not a hostname",
      path: ["listen"],
    });
    return;
  }
  // Decided from the parsed bytes, so every spelling of the unspecified
  // address ("::0", "0:0:0:0:0:0:0:0", "::ffff:0.0.0.0", ...) counts.
  const kind = classifyListenBytes(bytes);
  if (kind === "multicast" || kind === "broadcast") {
    ctx.addIssue({
      code: "custom",
      message: `listen must not be a ${kind} address`,
      path: ["listen"],
    });
  } else if (kind === "unspecified" && config.allowWildcard !== true) {
    ctx.addIssue({
      code: "custom",
      message: "a wildcard bind requires allowWildcard: true",
      path: ["listen"],
    });
  }
}

/**
 * The allowFrom breadth rule. An entry needs allowAnySource: true when it
 * covers a large share of an address family:
 *   - an IPv4 prefix shorter than /8;
 *   - an IPv6 prefix shorter than /16, unless it lies entirely within the
 *     link-local scope fe80::/10 or the unique-local scope fc00::/7 (so
 *     fe80::/10, fc00::/7 and fd00::/8 are accepted; neither scope is
 *     globally routable). fe00::/9 straddles fe80::/10 and is refused;
 *   - an IPv6 prefix that contains, or equals, a block that embeds all of
 *     IPv4, in any spelling: the IPv4-mapped block ::ffff:0:0/96 (on a
 *     dual-stack listener that is every IPv4 source), the IPv4-compatible
 *     block ::/96, the SIIT block ::ffff:0:0:0/96, the NAT64 well-known
 *     prefix 64:ff9b::/96, the NAT64 local-use prefix 64:ff9b:1::/48 and the
 *     6to4 prefix 2002::/16;
 *   - an IPv6 prefix inside one of those blocks whose embedded IPv4 prefix
 *     would be shorter than /8 (for example ::ffff:0.0.0.0/97, or
 *     2002:c000::/20, whose 6to4 address embeds 192.0.0.0/4).
 * Inside 64:ff9b:1::/48 the operator picks the RFC 6052 layout of each
 * longer NAT64 prefix, so the embedded address is not at a fixed position;
 * an entry there needs a prefix of /104 or longer, which pins at least the
 * first 8 IPv4 bits under every layout that fits in the /48.
 * Teredo (2001::/32, RFC 4380) addresses are
 * 2001:0:<server IPv4>:<flags>:<port>:<obfuscated client IPv4>, so they
 * embed IPv4 clients too. An entry that contains or equals 2001::/32 needs
 * allowAnySource, and so does an entry inside it shorter than /104: the
 * client IPv4 is the low 32 bits, and /104 pins at least 8 of them.
 * (2001:db8::/32, the documentation prefix, is outside 2001::/32.)
 * The list as a whole also needs allowAnySource when its entries together
 * cover every IPv4 source, counting entries in the fixed-layout blocks above
 * (all but the local-use NAT64 prefix) as the IPv4 ranges they embed (for
 * example 0.0.0.0/1 plus 128.0.0.0/1). Teredo entries do not count toward
 * that check: the client bits are obfuscated (inverted), so a Teredo entry
 * does not map to an IPv4 range in the plain spelling; the per-entry /104
 * floor above bounds each one instead.
 */
export const LAN_ALLOW_FROM_MIN_IPV4_PREFIX = 8;
export const LAN_ALLOW_FROM_MIN_IPV6_PREFIX = 16;

const IPV4_SPACE = 2 ** 32;

/** An IPv6 block that carries a whole IPv4 address right after its prefix. */
interface Ipv4Embedding {
  block: readonly number[];
  bits: number;
}

// Each block's 32 IPv4 bits start at bit `bits`, which is byte-aligned.
const IPV4_EMBEDDINGS: readonly Ipv4Embedding[] = [
  // ::ffff:0:0/96, IPv4-mapped
  { block: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], bits: 96 },
  // ::/96, IPv4-compatible
  { block: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], bits: 96 },
  // ::ffff:0:0:0/96, SIIT IPv4-translated
  { block: [0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0], bits: 96 },
  // 64:ff9b::/96, NAT64 well-known prefix
  { block: [0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], bits: 96 },
  // 2002::/16, 6to4
  { block: [0x20, 0x02], bits: 16 },
];

// 64:ff9b:1::/48, NAT64 local-use: the IPv4 position depends on the layout.
const NAT64_LOCAL_USE_BLOCK = [0, 0x64, 0xff, 0x9b, 0, 0x01];
const NAT64_LOCAL_USE_BITS = 48;
const NAT64_LOCAL_USE_MIN_PREFIX = 96 + LAN_ALLOW_FROM_MIN_IPV4_PREFIX;

// 2001::/32, Teredo: the obfuscated client IPv4 is the low 32 bits.
const TEREDO_BLOCK = [0x20, 0x01, 0, 0];
const TEREDO_BITS = 32;
const TEREDO_MIN_PREFIX = 96 + LAN_ALLOW_FROM_MIN_IPV4_PREFIX;

// IPv6 scopes that are never globally routable; a prefix wholly inside one
// is exempt from the IPv6 /16 floor.
const IPV6_LAN_SCOPES: readonly { block: readonly number[]; bits: number }[] = [
  { block: [0xfe, 0x80], bits: 10 }, // fe80::/10, link-local
  { block: [0xfc], bits: 7 }, // fc00::/7, unique-local
];

interface ParsedCidr {
  bytes: number[];
  prefix: number;
}

function parseCidr(entry: string): ParsedCidr | null {
  const slash = entry.lastIndexOf("/");
  if (slash < 0) return null;
  const bytes = parseIpBytes(entry.slice(0, slash));
  const prefixText = entry.slice(slash + 1);
  if (bytes === null || !/^\d{1,3}$/.test(prefixText)) return null;
  const prefix = Number(prefixText);
  return prefix <= bytes.length * 8 ? { bytes, prefix } : null;
}

// True when the first `bits` bits of `bytes` equal those of `block`.
function leadingBitsMatch(
  bytes: readonly number[],
  block: readonly number[],
  bits: number,
): boolean {
  for (let index = 0; index * 8 < bits; index += 1) {
    const take = Math.min(8, bits - index * 8);
    const mask = (0xff << (8 - take)) & 0xff;
    if (((bytes[index] ?? 0) & mask) !== ((block[index] ?? 0) & mask)) return false;
  }
  return true;
}

// True when the entry lies entirely within a LAN-only IPv6 scope.
function isWithinIpv6LanScope(cidr: ParsedCidr): boolean {
  return IPV6_LAN_SCOPES.some(
    (scope) => cidr.prefix >= scope.bits && leadingBitsMatch(cidr.bytes, scope.block, scope.bits),
  );
}

// The IPv4 range [start, end) an entry covers: a v4 entry directly, a v6
// entry inside a fixed-layout embedding block through the address it
// embeds, and a v6 entry that contains a whole embedding block as all of
// IPv4.
function ipv4RangeOf(cidr: ParsedCidr): [number, number] | null {
  const { bytes, prefix } = cidr;
  let v4: readonly number[];
  let v4Prefix: number;
  if (bytes.length === 4) {
    v4 = bytes;
    v4Prefix = prefix;
  } else {
    if (
      IPV4_EMBEDDINGS.some(
        (embedding) => prefix <= embedding.bits && leadingBitsMatch(bytes, embedding.block, prefix),
      )
    ) {
      return [0, IPV4_SPACE];
    }
    const inside = IPV4_EMBEDDINGS.find(
      (embedding) =>
        prefix > embedding.bits && leadingBitsMatch(bytes, embedding.block, embedding.bits),
    );
    if (inside === undefined) return null;
    const offset = inside.bits / 8;
    v4 = bytes.slice(offset, offset + 4);
    v4Prefix = Math.min(32, prefix - inside.bits);
  }
  const size = 2 ** (32 - v4Prefix);
  const address = v4.reduce((acc, byte) => acc * 256 + byte, 0);
  const start = address - (address % size);
  return [start, start + size];
}

// True when the entry contains, equals or lies inside 64:ff9b:1::/48 with a
// prefix too short to pin 8 IPv4 bits under every RFC 6052 layout.
function isBroadNat64LocalUse(cidr: ParsedCidr): boolean {
  return (
    cidr.prefix < NAT64_LOCAL_USE_MIN_PREFIX &&
    leadingBitsMatch(cidr.bytes, NAT64_LOCAL_USE_BLOCK, Math.min(cidr.prefix, NAT64_LOCAL_USE_BITS))
  );
}

// True when the entry contains, equals or lies inside 2001::/32 with a prefix
// too short to pin 8 bits of the embedded Teredo client IPv4.
function isBroadTeredo(cidr: ParsedCidr): boolean {
  return (
    cidr.prefix < TEREDO_MIN_PREFIX &&
    leadingBitsMatch(cidr.bytes, TEREDO_BLOCK, Math.min(cidr.prefix, TEREDO_BITS))
  );
}

/** Why an entry needs allowAnySource, as a refusal detail; null when it does not. */
function broadAllowFromReason(cidr: ParsedCidr): string | null {
  if (cidr.bytes.length === 16) {
    if (isBroadNat64LocalUse(cidr)) {
      return `an allowFrom entry overlapping the NAT64 local-use prefix 64:ff9b:1::/48 must be /${String(NAT64_LOCAL_USE_MIN_PREFIX)} or longer and must not contain it, unless allowAnySource: true`;
    }
    if (isBroadTeredo(cidr)) {
      return `an allowFrom entry overlapping the Teredo prefix 2001::/32 must be /${String(TEREDO_MIN_PREFIX)} or longer and must not contain it, unless allowAnySource: true`;
    }
    const range = ipv4RangeOf(cidr);
    if (range !== null && range[1] - range[0] > 2 ** (32 - LAN_ALLOW_FROM_MIN_IPV4_PREFIX)) {
      return `an allowFrom entry must not contain an IPv4-embedding block (::ffff:0:0/96, ::/96, ::ffff:0:0:0/96, 64:ff9b::/96, 2002::/16), and an entry inside one must embed an IPv4 prefix of /${String(LAN_ALLOW_FROM_MIN_IPV4_PREFIX)} or longer, unless allowAnySource: true`;
    }
    if (cidr.prefix < LAN_ALLOW_FROM_MIN_IPV6_PREFIX && !isWithinIpv6LanScope(cidr)) {
      return `an IPv6 allowFrom entry must be /${String(LAN_ALLOW_FROM_MIN_IPV6_PREFIX)} or longer, or lie within link-local fe80::/10 or unique-local fc00::/7, unless allowAnySource: true`;
    }
    return null;
  }
  return cidr.prefix < LAN_ALLOW_FROM_MIN_IPV4_PREFIX
    ? `an IPv4 allowFrom entry must be /${String(LAN_ALLOW_FROM_MIN_IPV4_PREFIX)} or longer unless allowAnySource: true`
    : null;
}

/** True when the entries together cover every IPv4 source address. */
export function lanAllowFromCoversAllIpv4(entries: readonly string[]): boolean {
  const ranges = entries
    .map((entry) => parseCidr(entry))
    .map((cidr) => (cidr === null ? null : ipv4RangeOf(cidr)))
    .filter((range): range is [number, number] => range !== null)
    .sort((a, b) => a[0] - b[0]);
  let covered = 0;
  for (const [start, end] of ranges) {
    if (start > covered) return false;
    covered = Math.max(covered, end);
  }
  return covered >= IPV4_SPACE;
}

function refineAllowFrom(
  config: Pick<ManagedGatewayLanConfig, "allowFrom" | "allowAnySource">,
  ctx: z.RefinementCtx,
): void {
  const anySource = config.allowAnySource === true;
  for (const [index, entry] of config.allowFrom.entries()) {
    const cidr = parseCidr(entry);
    if (cidr === null) {
      ctx.addIssue({ code: "custom", message: "Expected a CIDR", path: ["allowFrom", index] });
      continue;
    }
    const { bytes, prefix } = cidr;
    const hostBitsSet = bytes.some((byte, byteIndex) => {
      const networkBits = Math.min(8, Math.max(0, prefix - byteIndex * 8));
      return (byte & (0xff >> networkBits)) !== 0;
    });
    if (hostBitsSet) {
      ctx.addIssue({
        code: "custom",
        message: "allowFrom entries must be network addresses with no host bits set",
        path: ["allowFrom", index],
      });
    } else if (!anySource) {
      const reason = broadAllowFromReason(cidr);
      if (reason !== null) {
        ctx.addIssue({ code: "custom", message: reason, path: ["allowFrom", index] });
      }
    }
  }
  if (!anySource && lanAllowFromCoversAllIpv4(config.allowFrom)) {
    ctx.addIssue({
      code: "custom",
      message: "allowFrom entries that together cover all of IPv4 require allowAnySource: true",
      path: ["allowFrom"],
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

/** The cap for an alias, read only from own properties of aliasCaps. */
export function lookupAliasCap(
  aliasCaps: Readonly<Record<string, number>>,
  alias: string,
): number | undefined {
  return Object.hasOwn(aliasCaps, alias) ? aliasCaps[alias] : undefined;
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
      if (lookupAliasCap(config.aliasCaps, model) === undefined) {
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

type LanConfigFailure = Extract<LanConfigReadResult, { ok: false }>;

const HEX_RUN = /[0-9A-Fa-f]{64,}/g;

// Strips the known credential hashes and any run of 64 or more hex
// characters, so no detail can echo a token hash.
function redact(text: string, hashes: readonly string[]): string {
  let out = text;
  for (const hash of hashes) {
    if (hash !== "") out = out.replaceAll(hash, "[redacted]");
  }
  return out.replaceAll(HEX_RUN, "[redacted]");
}

function firstIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return "the LAN configuration is invalid";
  const at = issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : "";
  return `${at}${issue.message}`;
}

/**
 * The stamp that keys the reload cache: D5's (dev, ino, mtimeMs, size), plus
 * mode and uid so a chmod or chown that makes the file unsafe is re-checked
 * at once instead of serving the cached config.
 */
export interface LanConfigFileStamp {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
  mode: number;
  uid: number;
}

export function lanConfigFileStampsEqual(a: LanConfigFileStamp, b: LanConfigFileStamp): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeMs === b.mtimeMs &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.uid === b.uid
  );
}

function stampOf(stat: { [K in keyof LanConfigFileStamp]: number | bigint }): LanConfigFileStamp {
  return {
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    mtimeMs: Number(stat.mtimeMs),
    size: Number(stat.size),
    mode: Number(stat.mode),
    uid: Number(stat.uid),
  };
}

/**
 * True when a file is owned by someone other than `uid` or is group- or
 * world-writable. The owner check is skipped when `uid` is undefined, which
 * is the case where `process.getuid` does not exist (non-POSIX platforms);
 * the mode check still applies there.
 */
export function lanFileHasUnsafeOwnerOrMode(
  stat: { uid: number; mode: number },
  uid: number | undefined,
): boolean {
  return (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o022) !== 0;
}

interface OpenedFile {
  fd: number;
  stat: ReturnType<typeof fstatSync>;
}

function isSymlinkOpenError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ELOOP" || code === "EMLINK";
}

/**
 * Open a file with O_NOFOLLOW and check the opened descriptor: a regular
 * file, owned by the current uid, not group- or world-writable, optionally an
 * exact mode, and at most LAN_CONFIG_MAX_FILE_BYTES. The caller reads from
 * the returned fd, so the bytes read are the bytes that were checked.
 */
function openCheckedFile(
  path: string,
  label: string,
  exactMode?: number,
): OpenedFile | LanConfigFailure {
  if (O_NOFOLLOW === 0) {
    // No O_NOFOLLOW on this platform: fall back to an lstat refusal.
    try {
      if (lstatSync(path).isSymbolicLink()) {
        return {
          ok: false,
          code: "lan_config_unreadable",
          detail: `${label} must be a regular file, not a symlink`,
        };
      }
    } catch {
      return {
        ok: false,
        code: "lan_config_unreadable",
        detail: `${label} is missing or not readable`,
      };
    }
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    return {
      ok: false,
      code: "lan_config_unreadable",
      detail: isSymlinkOpenError(err)
        ? `${label} must be a regular file, not a symlink`
        : `${label} is missing or not readable`,
    };
  }
  const failure = checkOpenedFile(fd, label, exactMode);
  if ("ok" in failure) {
    closeSync(fd);
    return failure;
  }
  return { fd, stat: failure.stat };
}

function checkOpenedFile(
  fd: number,
  label: string,
  exactMode: number | undefined,
): { stat: ReturnType<typeof fstatSync> } | LanConfigFailure {
  let stat: ReturnType<typeof fstatSync>;
  try {
    stat = fstatSync(fd);
  } catch {
    return { ok: false, code: "lan_config_unreadable", detail: `${label} is not readable` };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      code: "lan_config_unreadable",
      detail: `${label} must be a regular file, not a symlink`,
    };
  }
  if (lanFileHasUnsafeOwnerOrMode(stat, process.getuid?.())) {
    return {
      ok: false,
      code: "lan_config_unsafe",
      detail: `${label} must be owned by the current user and not group- or world-writable`,
    };
  }
  if (exactMode !== undefined && (stat.mode & 0o777) !== exactMode) {
    return {
      ok: false,
      code: "lan_config_unsafe",
      detail: `${label} must be mode 0${exactMode.toString(8)}`,
    };
  }
  if (stat.size > LAN_CONFIG_MAX_FILE_BYTES) {
    return { ok: false, code: "lan_config_unsafe", detail: `${label} is larger than 1 MiB` };
  }
  return { stat };
}

// Reads at most LAN_CONFIG_MAX_FILE_BYTES from fd; null when the file holds
// more than that (it may have grown after the fstat).
function readCappedFd(fd: number): Buffer | null {
  const buffer = Buffer.alloc(LAN_CONFIG_MAX_FILE_BYTES + 1);
  let total = 0;
  for (;;) {
    const count = readSync(fd, buffer, total, buffer.length - total, null);
    if (count === 0) break;
    total += count;
    if (total > LAN_CONFIG_MAX_FILE_BYTES) return null;
  }
  return buffer.subarray(0, total);
}

function tlsFileFailure(
  path: string,
  label: string,
  exactMode?: number,
): LanConfigFailure | undefined {
  const opened = openCheckedFile(path, label, exactMode);
  if ("ok" in opened) return opened;
  closeSync(opened.fd);
  return undefined;
}

function tlsFailure(config: ManagedGatewayLanConfig): LanConfigFailure | undefined {
  if ("plaintext" in config.tls) return undefined;
  return (
    tlsFileFailure(config.tls.certFile, "the TLS certificate file") ??
    tlsFileFailure(config.tls.keyFile, "the TLS key file", 0o600)
  );
}

function bindingFailure(
  config: ManagedGatewayLanConfig,
  deps: ManagedGatewayLanConfigDeps,
): LanConfigFailure | undefined {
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
): LanConfigFailure | undefined {
  const others = new Set(deps.otherCredentialHashes);
  if (!config.clients.some((client) => others.has(client.tokenHash))) return undefined;
  return {
    ok: false,
    code: "lan_credential_collision",
    detail: "a LAN client token hash is also another credential",
  };
}

interface StampedRead {
  result: LanConfigReadResult;
  stamp?: LanConfigFileStamp;
}

export interface LanConfigReadOptions {
  /**
   * Test seam: called with the config path after the file is opened and its
   * descriptor checked, before any byte is read from that descriptor.
   * Test-only; production callers must not set it.
   * @internal
   */
  onCheckedOpen?: (path: string) => void;
}

function readConfigBytes(
  path: string,
  options: LanConfigReadOptions,
): { bytes: Buffer; stamp: LanConfigFileStamp } | LanConfigFailure {
  const opened = openCheckedFile(path, "the LAN configuration file");
  if ("ok" in opened) return opened;
  try {
    options.onCheckedOpen?.(path);
    const bytes = readCappedFd(opened.fd);
    if (bytes === null) {
      return {
        ok: false,
        code: "lan_config_unsafe",
        detail: "the LAN configuration file is larger than 1 MiB",
      };
    }
    return { bytes, stamp: stampOf(opened.stat) };
  } catch {
    return {
      ok: false,
      code: "lan_config_unreadable",
      detail: "the LAN configuration file is not readable",
    };
  } finally {
    closeSync(opened.fd);
  }
}

function validateConfig(raw: unknown, deps: ManagedGatewayLanConfigDeps): LanConfigReadResult {
  const parsed = ManagedGatewayLanConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: "lan_config_invalid", detail: firstIssueMessage(parsed.error) };
  }
  const failure =
    tlsFailure(parsed.data) ??
    bindingFailure(parsed.data, deps) ??
    collisionFailure(parsed.data, deps);
  if (failure !== undefined) return failure;
  return { ok: true, config: parsed.data, plaintextWarning: "plaintext" in parsed.data.tls };
}

function readStamped(
  path: string,
  deps: ManagedGatewayLanConfigDeps,
  options: LanConfigReadOptions = {},
): StampedRead {
  const read = readConfigBytes(path, options);
  if ("ok" in read) return { result: read };
  let raw: unknown;
  try {
    raw = JSON.parse(read.bytes.toString("utf8"));
  } catch {
    return {
      result: {
        ok: false,
        code: "lan_config_invalid",
        detail: "the LAN configuration file is not valid JSON",
      },
      stamp: read.stamp,
    };
  }
  return { result: validateConfig(raw, deps), stamp: read.stamp };
}

function redactResult(
  result: LanConfigReadResult,
  deps: ManagedGatewayLanConfigDeps,
): LanConfigReadResult {
  return result.ok
    ? result
    : { ...result, detail: redact(result.detail, deps.otherCredentialHashes) };
}

/**
 * Read and validate the LAN config. Never throws: every failure becomes
 * `{ ok: false, code, detail }`, and no detail ever echoes a token hash.
 * The config, certificate and key are each opened with O_NOFOLLOW and checked
 * through the opened descriptor; the config bytes are read from that same fd.
 */
export function readManagedGatewayLanConfig(
  path: string,
  deps: ManagedGatewayLanConfigDeps,
  options: LanConfigReadOptions = {},
): LanConfigReadResult {
  return redactResult(readStamped(path, deps, options).result, deps);
}

export interface LanConfigWriteOptions {
  /** Test seam: the random tmp-name suffix (default: 12 random hex chars). */
  randomSuffix?: () => string;
  /** Test seam: called with the tmp path and fd right after it is created. */
  onTmpFileOpen?: (tmp: string, fd: number) => void;
}

function writeAll(fd: number, body: string): void {
  const bytes = Buffer.from(body, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

function fsyncDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Atomically replace the config. The sibling tmp file has a random name and
 * is created exclusively (O_EXCL, plus O_NOFOLLOW where available) at 0600,
 * so a planted file or symlink is never followed. The fd is fchmodded and
 * fsynced, renamed over the target, and the directory is fsynced. On failure
 * only the tmp file this call created is removed.
 */
export function writeManagedGatewayLanConfig(
  path: string,
  config: ManagedGatewayLanConfig,
  options: LanConfigWriteOptions = {},
): void {
  const body = JSON.stringify(ManagedGatewayLanConfigSchema.parse(config), null, 2) + "\n";
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const suffix = options.randomSuffix?.() ?? randomBytes(6).toString("hex");
  const tmp = join(dir, `.${basename(path)}.tmp-${String(process.pid)}-${suffix}`);
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
      0o600,
    );
    created = true;
    options.onTmpFileOpen?.(tmp, fd);
    fchmodSync(fd, 0o600);
    writeAll(fd, body);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
    created = false;
    fsyncDirectory(dir);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // the descriptor may already be closed; the original error stands
      }
    }
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {
        // the tmp file may already be gone; the original error stands
      }
    }
    throw err;
  }
}

export interface LanConfigCache {
  read(): LanConfigReadResult;
}

/**
 * Hot-reload cache for the LAN config (D5): the file is re-read only when
 * (dev, ino, mtimeMs, size) changes, or its mode or owner changes. An invalid re-read fails closed with
 * `lan_config_invalid`; the stale config is never served again. A same-size
 * content change whose mtime is restored to the old value is not detected;
 * that is the accepted D5 trade-off, since setting an arbitrary mtime needs
 * the file owner's privilege.
 */
export function createLanConfigCache(
  path: string,
  deps: ManagedGatewayLanConfigDeps,
): LanConfigCache {
  let stamp: LanConfigFileStamp | null = null;
  let cached: LanConfigReadResult | null = null;
  return {
    read(): LanConfigReadResult {
      let current: LanConfigFileStamp;
      try {
        current = stampOf(lstatSync(path));
      } catch {
        stamp = null;
        cached = null;
        return {
          ok: false,
          code: "lan_config_invalid",
          detail: "the LAN configuration file is not readable",
        };
      }
      if (cached !== null && stamp !== null && lanConfigFileStampsEqual(current, stamp)) {
        return cached;
      }
      const read = readStamped(path, deps);
      // Key the cache on the stamp of the bytes actually read when known.
      stamp = read.stamp ?? current;
      const result = redactResult(read.result, deps);
      cached = result.ok
        ? result
        : { ok: false, code: "lan_config_invalid", detail: result.detail };
      return cached;
    },
  };
}
