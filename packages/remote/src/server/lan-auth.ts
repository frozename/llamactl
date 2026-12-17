import { randomBytes, timingSafeEqual } from "node:crypto";

import { extractBearer, hashToken } from "./auth.js";

/**
 * LAN ingress client authentication (#1680 §2). The LAN listener mints
 * `ll_lan_` tokens, stores only their SHA-256 hashes and admits a client
 * only on a constant-time full scan over every entry. Every refusal —
 * missing bearer, foreign prefix, oversized token, no match, disabled
 * client — returns the same constant 401 body and headers, never echoing
 * the token, its hash or the client id. The internal failure reason is
 * for the audit log only and never leaves the process.
 *
 * Authentication is total over the clients array: a malformed entry (a
 * stored hash that is not 64 lowercase hex characters, or not an object
 * at all) is a non-match, never an exception, so one bad entry cannot
 * lock every other client out.
 */

export const LAN_TOKEN_PREFIX = "ll_lan_";
/** A LAN token is the prefix plus 43 base64url chars; anything longer is refused. */
const LAN_TOKEN_MAX_LENGTH = 128;
/** A stored client hash: a SHA-256 digest as exactly 64 lowercase hex characters. */
const LAN_TOKEN_HASH = /^[0-9a-f]{64}$/;
/** Every token character must be visible ASCII; no whitespace, no control characters. */
const LAN_TOKEN_CHARS = /^[\x21-\x7e]+$/;

export function generateLanToken(): { token: string; hash: string } {
  const token = `${LAN_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { token, hash: hashToken(token) };
}

/** Why the LAN ingress refused a request, as the audit log records it. */
export type LanAuthFailureReason = "missing" | "bad_prefix" | "too_long" | "no_match" | "disabled";

/** The slice of a LAN client entry authentication needs. */
export interface LanAuthClient {
  tokenHash: string;
  disabled?: boolean | undefined;
}

const LAN_UNAUTHORIZED_BODY = '{"error":{"type":"authentication_error","code":"invalid_bearer"}}';

function lanUnauthorized(): Response {
  return new Response(LAN_UNAUTHORIZED_BODY, {
    status: 401,
    headers: {
      "content-type": "application/json",
      "www-authenticate": "Bearer",
    },
  });
}

type LanAuthOutcome<C> = { ok: true; client: C } | { ok: false; reason: LanAuthFailureReason };

/**
 * Constant-time comparison of the presented token's digest with one
 * stored hash. A stored hash that is not well-formed is a non-match; it
 * never reaches timingSafeEqual, which throws on unequal lengths.
 */
function storedHashMatches(presentedDigest: Buffer, storedHash: unknown): boolean {
  if (typeof storedHash !== "string" || !LAN_TOKEN_HASH.test(storedHash)) return false;
  return timingSafeEqual(presentedDigest, Buffer.from(storedHash, "hex"));
}

/** `disabled` is clear only when absent or exactly `false`; anything else refuses. */
function isDisabled(client: LanAuthClient): boolean {
  const disabled: unknown = client.disabled;
  return disabled !== undefined && disabled !== false;
}

function inspectLanClient<C extends LanAuthClient>(
  req: Request,
  clients: readonly C[],
): LanAuthOutcome<C> {
  // extractBearer trims surrounding whitespace, so a leading space or a
  // trailing newline is gone before the checks below; a NUL or any other
  // control or whitespace character that survives is refused here.
  const token = extractBearer(req);
  if (token === null) return { ok: false, reason: "missing" };
  // Foreign credential shapes (agent, sandbox, relay) and oversized tokens
  // are refused before any hash comparison, with the same 401 as no match.
  if (!token.startsWith(LAN_TOKEN_PREFIX) || !LAN_TOKEN_CHARS.test(token)) {
    return { ok: false, reason: "bad_prefix" };
  }
  if (token.length > LAN_TOKEN_MAX_LENGTH) return { ok: false, reason: "too_long" };
  return scanLanClients(Buffer.from(hashToken(token), "hex"), clients);
}

/**
 * The presented token is hashed once by the caller. Then a full scan, the
 * `namedBearerFor` shape: every entry is compared even after a match, so
 * the timing shows neither a near miss nor position. Any matching entry
 * that is disabled refuses the token, whatever the order.
 */
function scanLanClients<C extends LanAuthClient>(
  presentedDigest: Buffer,
  clients: readonly C[],
): LanAuthOutcome<C> {
  let match: C | null = null;
  let disabledMatch = false;
  for (const client of clients) {
    // The array may come from unvalidated config: skip anything not an object.
    const entry: unknown = client;
    if (typeof entry !== "object" || entry === null) continue;
    if (!storedHashMatches(presentedDigest, client.tokenHash)) continue;
    if (isDisabled(client)) disabledMatch = true;
    else match ??= client;
  }
  if (disabledMatch) return { ok: false, reason: "disabled" };
  if (match === null) return { ok: false, reason: "no_match" };
  return { ok: true, client: match };
}

export function authenticateLanClient<C extends LanAuthClient>(
  req: Request,
  clients: readonly C[],
): { ok: true; client: C } | { ok: false; response: Response } {
  const outcome = inspectLanClient(req, clients);
  if (outcome.ok) return outcome;
  return { ok: false, response: lanUnauthorized() };
}

/**
 * The audit-log reason for a refused request, null when it would
 * authenticate. Never exposed in any response.
 */
export function lanAuthFailureReason(
  req: Request,
  clients: readonly LanAuthClient[],
): LanAuthFailureReason | null {
  const outcome = inspectLanClient(req, clients);
  return outcome.ok ? null : outcome.reason;
}
