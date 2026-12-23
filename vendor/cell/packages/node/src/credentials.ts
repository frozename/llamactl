import type { FileHandle } from "node:fs/promises";

import {
  type DataPlaneVerb,
  decodeExecToken,
  hasNoCredentialContent,
  matchesCappedExecExpiry,
  type SandboxClientClaimsV1,
  SandboxClientClaimsV1Schema,
  type SandboxExecClaimsV1,
  SandboxExecClaimsV1Schema,
  uniqueClaimKeys,
} from "@cell/contract";
import { createHmac, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { getuid } from "node:process";

import type { StoredLease } from "./lease-schema.js";

const hmacTagBytes = 32;
const minExecTokenKeyBytes = 32;
const maxExecTokenKeyBytes = 4096;
const controlSkewS = 30;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type ExecLeaseBinding = {
  readonly id: string;
  readonly client: string;
  readonly authenticatedClient: string;
  readonly node: string;
  readonly kind: string;
  readonly classId: string;
  readonly workspaceKey: string;
  readonly expiresAt: number;
  readonly state: StoredLease["state"];
  readonly liveVerbs: readonly DataPlaneVerb[];
  readonly maintenanceGranted: boolean;
};

const invalidLease = { ok: false, code: "lease_invalid", message: "Invalid lease" } as const;
const preempted = { ok: false, code: "preempted", message: "Lease preempted" } as const;
const rejected = { ok: false, code: "reject", message: "Verb not granted" } as const;

export type ExecTokenVerification =
  | { readonly ok: true; readonly claims: SandboxExecClaimsV1 }
  | typeof invalidLease
  | typeof preempted
  | typeof rejected;

export type ControlSignatureAlgorithm =
  "EdDSA" | "ES256" | "ES384" | "ES512" | "PS256" | "PS384" | "PS512" | "RS256" | "RS384" | "RS512";

function validMac(key: Uint8Array, payload: string, encodedTag: string): boolean {
  if (encodedTag.length !== Math.ceil((hmacTagBytes * 4) / 3)) return false;
  const received = Buffer.from(encodedTag, "base64url");
  if (received.byteLength !== hmacTagBytes || received.toString("base64url") !== encodedTag) {
    return false;
  }
  const expected = createHmac("sha256", key).update(payload, "ascii").digest();
  return timingSafeEqual(expected, received);
}

export function mintExecToken(input: {
  readonly key: Uint8Array;
  readonly claims: SandboxExecClaimsV1;
  readonly leaseExpiresAt: number;
}): string {
  if (input.key.byteLength < minExecTokenKeyBytes) {
    throw new Error("Exec token key must contain at least 32 bytes");
  }
  const parsed = SandboxExecClaimsV1Schema.parse(input.claims);
  if (!matchesCappedExecExpiry(parsed, input.leaseExpiresAt)) {
    throw new Error("Exec token expiry must match the lease cap");
  }
  const payload = Buffer.from(JSON.stringify(parsed), "utf8").toString("base64url");
  const tag = createHmac("sha256", input.key).update(payload, "ascii").digest("base64url");
  return `${payload}.${tag}`;
}

function matchesLease(claims: SandboxExecClaimsV1, lease: ExecLeaseBinding): boolean {
  return (
    claims.node === lease.node &&
    claims.leaseId === lease.id &&
    claims.client === lease.client &&
    claims.client === lease.authenticatedClient &&
    claims.kind === lease.kind &&
    claims.class === lease.classId &&
    claims.workspaceKey === lease.workspaceKey
  );
}

/**
 * Authorizes only with a live binding read in the same lease-store transaction as
 * the verb's admission. The transport must supply authenticatedClient from the
 * forced-command identity, never from token claims, the header or the lease owner.
 */
export function verifyExecToken(
  input: {
    readonly token: string;
    readonly key: Uint8Array;
    readonly verb: DataPlaneVerb;
    readonly now: number;
  } & (
    | { readonly leaseBinding: ExecLeaseBinding | undefined; readonly resolveLeaseBinding?: never }
    | {
        readonly leaseBinding?: never;
        readonly resolveLeaseBinding: (claims: SandboxExecClaimsV1) => ExecLeaseBinding | undefined;
      }
  ),
): ExecTokenVerification {
  const separator = input.token.indexOf(".");
  if (separator < 0 || input.key.byteLength < minExecTokenKeyBytes) return invalidLease;
  if (!validMac(input.key, input.token.slice(0, separator), input.token.slice(separator + 1))) {
    return invalidLease;
  }
  const claims = decodeExecToken(input.token);
  if (claims === undefined) return invalidLease;
  const { now, verb } = input;
  if (!(claims.iat <= now && now < claims.exp)) return invalidLease;
  const lease = input.resolveLeaseBinding?.(claims) ?? input.leaseBinding;
  if (lease === undefined || !matchesLease(claims, lease) || !(now < lease.expiresAt)) {
    return invalidLease;
  }
  if (lease.state === "preempted") return preempted;
  if (lease.state !== "active") return invalidLease;
  if (
    !claims.verbs.includes(verb) ||
    !lease.liveVerbs.includes(verb) ||
    (verb === "gc" && !lease.maintenanceGranted)
  ) {
    return rejected;
  }
  return { ok: true, claims };
}

export function decodeControlClaims(bytes: Uint8Array): SandboxClientClaimsV1 | undefined {
  try {
    const json = utf8.decode(bytes);
    const claims: unknown = JSON.parse(json);
    const parsed = SandboxClientClaimsV1Schema.safeParse(claims);
    return parsed.success && uniqueClaimKeys(json) ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function validControlTime(claims: SandboxClientClaimsV1, now: number): boolean {
  return claims.iat <= now + controlSkewS && now < claims.exp;
}

export type ControlCredentialKey = {
  readonly issuer: string;
  readonly keyId: string;
  readonly algorithm: ControlSignatureAlgorithm;
  readonly clients: readonly string[];
  readonly nodes: readonly string[];
};

export interface ControlCredentialVerifier {
  /**
   * Use the configured issuer, key ID and algorithm to verify the raw credential.
   * Return only the exact claims bytes covered by a valid signature.
   */
  verify(input: {
    readonly credential: string;
    readonly claimsBytes: Uint8Array;
    readonly issuer: string;
    readonly keyId: string;
    readonly algorithm: ControlSignatureAlgorithm;
  }): Promise<Uint8Array | undefined>;
}

const unauthorized = { ok: false, code: "UNAUTHORIZED", message: "Unauthorized" } as const;

export async function verifyControlCredential(input: {
  readonly credential: string;
  readonly claimsBytes: Uint8Array;
  readonly keyId: string;
  readonly localNode: string;
  readonly now: number;
  readonly keys: readonly ControlCredentialKey[];
  readonly verifier: ControlCredentialVerifier;
}): Promise<{ readonly ok: true; readonly claims: SandboxClientClaimsV1 } | typeof unauthorized> {
  const candidate = decodeControlClaims(input.claimsBytes);
  const configured = input.keys.find(
    (key) => key.issuer === candidate?.iss && key.keyId === input.keyId,
  );
  if (configured === undefined) return unauthorized;

  let authenticated: Uint8Array | undefined;
  try {
    authenticated = await input.verifier.verify({
      credential: input.credential,
      claimsBytes: input.claimsBytes,
      issuer: configured.issuer,
      keyId: configured.keyId,
      algorithm: configured.algorithm,
    });
  } catch {
    return unauthorized;
  }
  if (authenticated === undefined) return unauthorized;
  const claims = decodeControlClaims(authenticated);
  if (
    claims?.iss !== configured.issuer ||
    claims.node !== input.localNode ||
    !configured.nodes.includes(claims.node) ||
    !configured.clients.includes(claims.client) ||
    !validControlTime(claims, input.now)
  ) {
    return unauthorized;
  }
  return { ok: true, claims };
}

async function openKeyFile(
  openConfiguredFile: (flags: number) => Promise<FileHandle>,
): Promise<FileHandle> {
  try {
    return await openConfiguredFile(
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    throw new Error("Could not open exec token key file");
  }
}

/** The embedder binds the opener to the provisioned host path, never a request path. */
export async function loadExecTokenKey(
  openConfiguredFile: (flags: number) => Promise<FileHandle>,
): Promise<Uint8Array> {
  await using file = await openKeyFile(openConfiguredFile);
  const details = await file.stat();
  if (!details.isFile() || (details.mode & 0o077) !== 0 || details.uid !== getuid?.()) {
    throw new Error("Exec token key file must be a private regular file owned by the node user");
  }

  // Bound the read even if the file grows after the descriptor was checked.
  const buffer = new Uint8Array(maxExecTokenKeyBytes + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  if (length < minExecTokenKeyBytes || length > maxExecTokenKeyBytes) {
    throw new Error("Exec token key must contain 32 to 4096 bytes");
  }
  return buffer.subarray(0, length);
}

const labeledValue =
  /\b((?:authorization|execToken|token|credential|secret|api[_-]?key|key)["']?[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+)/gi;
const bearerValue = /\bBearer[ \t]+[^\s"']+/gi;
const basicAuthorizationValue = /\b(authorization["']?[ \t]*[:=][ \t]*)Basic[ \t]+[^\s"']+/gi;
const redacted = "[REDACTED]";

function isOpaqueToken(value: string): boolean {
  const segments = value.split(".");
  const token =
    (segments.length === 2 && segments[1]?.length === 43) ||
    (segments.length === 3 && (segments[1]?.length ?? 0) >= 8);
  return token && segments.every((segment) => /^[A-Za-z0-9_-]+$/.test(segment));
}

/** Screen contract credential content and credential-shaped transport values. */
export function isCredentialValue(value: string): boolean {
  return (
    !hasNoCredentialContent(value) ||
    isOpaqueToken(value) ||
    /\b(?:authorization|execToken|token|credential|secret|api[_-]?key|key)[ \t]*[:=]/i.test(
      value,
    ) ||
    /^bearer /i.test(value)
  );
}

export function redactCredentials(value: string): string {
  if (!hasNoCredentialContent(value)) return redacted;
  return value
    .replaceAll(basicAuthorizationValue, `$1${redacted}`)
    .replaceAll(bearerValue, redacted)
    .replaceAll(labeledValue, `$1${redacted}`)
    .split(/(\s+)/)
    .map((part) => (part.split(/[^A-Za-z0-9_.-]+/).some(isOpaqueToken) ? redacted : part))
    .join("");
}
