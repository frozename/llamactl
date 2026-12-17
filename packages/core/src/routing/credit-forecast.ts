import { z } from "zod";

import { evidenceCutoff } from "./credit-evidence-warning.js";
import { managedId } from "./managed-provider.js";
export { evidenceWarning } from "./credit-evidence-warning.js";

const day = 86_400_000;
const nanos = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,18})$/)
  .refine((v) => v.length < 19 || v <= "9223372036854775807");
const timestamp = z.int().nonnegative();
const poolStatus = z.strictObject({
  conservative: z.literal(true).optional(),
  poolId: managedId,
  kind: z.enum(["openai", "anthropic"]),
  modelIds: z.array(managedId),
  availableModelIds: z.array(managedId).optional(),
  statementRevision: z.int().positive().optional(),
  generation: z.int().positive(),
  available: z.boolean(),
  expiresAt: timestamp,
  evidenceUntil: timestamp,
  reconciliation: z
    .strictObject({
      expectedRemainingNanos: nanos.nullable(),
      reportedPaidNanos: nanos.nullable(),
      reconciled: z.boolean(),
    })
    .optional(),
  grantNanos: nanos,
  spentNanos: nanos,
  heldNanos: nanos,
  externalNanos: nanos,
  marginNanos: nanos,
  usableNanos: nanos,
});
export type Pool = z.infer<typeof poolStatus>;
export const IncludedStatusV1 = z
  .strictObject({ schemaVersion: z.literal(1), pools: z.array(poolStatus) })
  .refine((s) => new Set(s.pools.map((p) => p.poolId)).size === s.pools.length);
export type IncludedStatus = z.infer<typeof IncludedStatusV1>;
export interface Forecast {
  poolId: string;
  generation: number;
  available: boolean;
  dailyTargetNanos: string;
  protectedNanos: string;
  projectedUnusedNanos: string | null;
  surplusNanos: string;
  backgroundNanos: string;
  backgroundWindow?: {
    poolId: string;
    generation: number;
    statementRevision: number;
    createdAt: number;
    validUntil: number;
    floorNanos: string;
    openingNanos: string;
  };
}
export const forecastInput = z.strictObject({
  poolId: managedId,
  generation: z.int().positive(),
  finishGuardMs: z.int().positive(),
  observedMs: z
    .int()
    .positive()
    .max(7 * day),
  observedPriorityNanos: nanos,
  highNanos: nanos,
  operationalFloorNanos: nanos,
  committedNanos: nanos,
  expectedDemandNanos: nanos,
  eligibleBacklogNanos: nanos,
  serviceLimitNanos: nanos,
});
export type ForecastInput = z.infer<typeof forecastInput>;

// The evidence and completion guards match the gateway's transactional admission cutoffs.
export function dispatchableUntil(pool: Pool): number {
  return evidenceCutoff(pool.evidenceUntil, pool.expiresAt);
}

export function confirmedPool(pool: Pool, now: number): boolean {
  return pool.heldNanos === "0" && dispatchableUntil(pool) > now && validSnapshot(pool, now);
}

function validSnapshot(pool: Pool, now: number): boolean {
  const report = pool.reconciliation;
  if (
    pool.conservative &&
    (!report ||
      BigInt(pool.marginNanos) < 5010000000n ||
      (BigInt(pool.marginNanos) - 10000000n) * 10n < BigInt(pool.grantNanos))
  )
    return false;
  if (
    report &&
    ((!pool.conservative &&
      pool.spentNanos !== "0" &&
      (!report.reconciled || report.reportedPaidNanos !== "0")) ||
      (report.reportedPaidNanos !== null && report.reportedPaidNanos !== "0") ||
      report.expectedRemainingNanos === null ||
      BigInt(report.expectedRemainingNanos) < BigInt(pool.usableNanos))
  )
    return false;
  const accounted =
    BigInt(pool.spentNanos) +
    BigInt(pool.heldNanos) +
    BigInt(pool.externalNanos) +
    BigInt(pool.marginNanos) +
    BigInt(pool.usableNanos);
  return (
    pool.available &&
    pool.expiresAt > now &&
    pool.evidenceUntil > now &&
    BigInt(pool.usableNanos) > 0n &&
    accounted <= BigInt(pool.grantNanos)
  );
}

function minimum(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
function maximum(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export function forecastPool(pool: Pool, now: number, input?: ForecastInput): Forecast {
  const policy =
    input?.poolId === pool.poolId && input.generation === pool.generation ? input : undefined;
  const remaining = BigInt(pool.expiresAt) - BigInt(now) - BigInt(policy?.finishGuardMs ?? 60000);
  const available = validSnapshot(pool, now) && remaining > 0n;
  const usable = available ? BigInt(pool.usableNanos) : 0n;
  const dailyTarget = available ? (usable * BigInt(day)) / remaining : 0n;
  let protectedAmount = usable;
  let surplus = 0n;
  let background = 0n;
  let projectedUnused: string | null = null;
  if (available && policy) {
    const observed = BigInt(policy.observedMs);
    // Round future liabilities up, even for fractional remaining days.
    const projected = (BigInt(policy.observedPriorityNanos) * remaining + observed - 1n) / observed;
    const high = maximum(projected, BigInt(policy.highNanos));
    protectedAmount = minimum(usable, maximum(high, BigInt(policy.operationalFloorNanos)));
    surplus = maximum(0n, usable - protectedAmount - BigInt(policy.committedNanos));
    background = pool.conservative
      ? 0n
      : minimum(
          surplus,
          minimum(BigInt(policy.eligibleBacklogNanos), BigInt(policy.serviceLimitNanos)),
        );
    projectedUnused = String(maximum(0n, usable - BigInt(policy.expectedDemandNanos)));
  }
  const validUntil = Math.min(
    now + 300000,
    dispatchableUntil(pool),
    pool.expiresAt - (policy?.finishGuardMs ?? 0),
  );
  return {
    poolId: pool.poolId,
    generation: pool.generation,
    available,
    dailyTargetNanos: String(dailyTarget),
    protectedNanos: String(protectedAmount),
    projectedUnusedNanos: projectedUnused,
    surplusNanos: String(surplus),
    backgroundNanos: String(background),
    ...(pool.statementRevision !== undefined &&
    background > 0n &&
    pool.heldNanos === "0" &&
    validUntil > now
      ? {
          backgroundWindow: {
            poolId: pool.poolId,
            generation: pool.generation,
            statementRevision: pool.statementRevision,
            createdAt: now,
            validUntil,
            floorNanos: String(usable - background),
            openingNanos: String(usable),
          },
        }
      : {}),
  };
}

const supervisorReport = z.strictObject({
  poolId: managedId,
  revision: z.int().positive(),
  generation: z.int().positive(),
  state: z.enum(["suspended", "held", "expired", "guarded", "exhausted", "ready"]),
  openAttempts: z.int().nonnegative(),
  heldNanos: nanos,
  spentNanos: nanos,
  usableNanos: nanos,
  expectedRemainingNanos: nanos.nullable(),
  reportedPaidNanos: nanos.nullable(),
  reportedAt: timestamp.nullable(),
  reconciled: z.boolean(),
  evidenceUntil: timestamp,
  expiresAt: timestamp,
  alerts: z.array(z.enum(["overdue", "unreconciled", "paid", "guarded", "expiry"])),
});
const supervision = z.strictObject({
  at: timestamp,
  validUntil: timestamp,
  local: z.boolean(),
  cloud: z.boolean(),
  reports: z
    .array(
      z.union([
        supervisorReport,
        z.strictObject({
          poolId: managedId,
          state: z.literal("unknown"),
          alerts: z.tuple([z.literal("ledger_unavailable")]),
        }),
        z.strictObject({
          poolId: managedId,
          state: z.literal("unregistered"),
          reconciled: z.literal(false),
          reportedPaidNanos: z.null(),
          alerts: z.tuple([z.literal("unregistered")]),
        }),
      ]),
    )
    .min(1)
    .max(100),
});
export function supervisionAudit(
  raw: unknown,
  now: number,
): {
  advisoryOnly: true;
  at: number;
  validUntil: number;
  local: boolean;
  cloud: boolean;
  reports: (z.infer<typeof supervision>["reports"][number] & { evidenceExpired: boolean })[];
} {
  const snapshot = supervision.parse(raw);
  if (
    snapshot.at > now ||
    snapshot.validUntil <= now ||
    snapshot.validUntil - snapshot.at > 180000 ||
    new Set(snapshot.reports.map((row) => row.poolId)).size !== snapshot.reports.length
  )
    throw new Error("Invalid or stale supervision");
  return {
    ...snapshot,
    advisoryOnly: true,
    reports: snapshot.reports.map((row) => ({
      ...row,
      evidenceExpired: !("evidenceUntil" in row) || row.evidenceUntil <= now,
    })),
  };
}
