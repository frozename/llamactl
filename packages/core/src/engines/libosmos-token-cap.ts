// Part of #557

/**
 * Largest token cap osmos-api accepts: request.c at 934b51b9 reads
 * max_completion_tokens when non-null, else max_tokens, as a non-negative
 * JSON integer of at most nine characters, and answers 400 otherwise.
 * reply.c trims the cap to the remaining context, so a larger cap means
 * nothing more.
 */
export const LIBOSMOS_MAX_TOKEN_CAP = 999_999_999;

const TOKEN_CAP_KEYS = ["max_completion_tokens", "max_tokens"] as const;

/**
 * Clamp an integer max_completion_tokens or max_tokens above
 * LIBOSMOS_MAX_TOKEN_CAP down to it and return the clamped keys, so the
 * proxy can name them in the libosmos_greedy_rewrite log line. Absent keys
 * are never added; null, negative, fractional, non-number and in-range
 * values are left for osmos-api to judge.
 */
export function clampLibosmosTokenCaps(body: Record<string, unknown>): string[] {
  const clamped: string[] = [];
  for (const key of TOKEN_CAP_KEYS) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (typeof value === "number" && Number.isInteger(value) && value > LIBOSMOS_MAX_TOKEN_CAP) {
      body[key] = LIBOSMOS_MAX_TOKEN_CAP;
      clamped.push(key);
    }
  }
  return clamped;
}
