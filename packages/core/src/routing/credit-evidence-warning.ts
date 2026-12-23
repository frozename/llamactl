export function evidenceCutoff(evidenceUntil: number, expiresAt: number): number {
  const EVIDENCE_MARGIN_MS = 120 * 1000;
  const EXPIRY_MARGIN_MS = 60 * 60 * 1000;
  return Math.min(evidenceUntil - EVIDENCE_MARGIN_MS, expiresAt - EXPIRY_MARGIN_MS);
}
export function evidenceWarning(
  now: number,
  evidenceUntil: number,
  expiresAt: number,
): "closed" | "urgent" | "refresh" | "fresh" {
  if (
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    !Number.isSafeInteger(evidenceUntil) ||
    evidenceUntil <= 0 ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  ) {
    return "closed";
  }

  const URGENT_WINDOW_MS = 60 * 60 * 1000;
  const REFRESH_WINDOW_MS = 6 * 60 * 60 * 1000;

  const cutoff = evidenceCutoff(evidenceUntil, expiresAt);

  if (now >= cutoff) {
    return "closed";
  }

  const remaining = cutoff - now;

  if (remaining <= URGENT_WINDOW_MS) {
    return "urgent";
  }

  if (remaining <= REFRESH_WINDOW_MS) {
    return "refresh";
  }

  return "fresh";
}
