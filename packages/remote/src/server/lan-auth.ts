import { randomBytes } from "node:crypto";

import { bearerHashMatches, extractBearer, hashToken } from "./auth.js";

/**
 * LAN ingress client authentication (#1680 §2). The LAN listener mints
 * `ll_lan_` tokens, stores only their SHA-256 hashes and admits a client
 * only on a constant-time full scan over every entry. Every refusal —
 * missing bearer, foreign prefix, oversized token, no match, disabled
 * client — returns the same constant 401 body and headers, never echoing
 * the token, its hash or the client id. The internal failure reason is
 * for the audit log only and never leaves the process.
 */

export const LAN_TOKEN_PREFIX = "ll_lan_";
/** A LAN token is the prefix plus 43 base64url chars; anything longer is refused. */
const LAN_TOKEN_MAX_LENGTH = 128;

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

function inspectLanClient<C extends LanAuthClient>(
  req: Request,
  clients: readonly C[],
): LanAuthOutcome<C> {
  const token = extractBearer(req);
  if (token === null) return { ok: false, reason: "missing" };
  // Foreign credential shapes (agent, sandbox, relay) and oversized tokens
  // are refused before any hash comparison, with the same 401 as no match.
  if (!token.startsWith(LAN_TOKEN_PREFIX)) return { ok: false, reason: "bad_prefix" };
  if (token.length > LAN_TOKEN_MAX_LENGTH) return { ok: false, reason: "too_long" };
  // Full scan, the `namedBearerFor` shape: every entry is compared even
  // after a match, so the timing shows neither a near miss nor position.
  let match: C | null = null;
  for (const client of clients) {
    if (bearerHashMatches(token, client.tokenHash) && match === null) match = client;
  }
  if (match === null) return { ok: false, reason: "no_match" };
  if (match.disabled === true) return { ok: false, reason: "disabled" };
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
