import {
  confirmedPool,
  dispatchableUntil,
  evidenceWarning,
  type Forecast,
  type ForecastInput,
  forecastPool,
  type IncludedStatus,
  IncludedStatusV1,
  type Pool,
  supervisionAudit,
} from "@llamactl/core/routing/credit-forecast";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";

import { lstatSync, readFileSync } from "../safe-fs.js";
import { inspectManagedProviders, type ProviderProjection } from "./sirius-providers.js";

export interface CostProjection {
  provider: ProviderProjection;
  matched: boolean;
  available: boolean;
  pool: Pool | null;
  evidence: ReturnType<typeof evidenceWarning> | "unknown";
}

export interface Advisory {
  schemaVersion: 1;
  resource: string;
  protocol: "responses" | "messages";
  revision: number;
  available: boolean;
  validUntil: number;
  eligibleForBackgroundWork: false;
  advisoryOnly: true;
}
async function readStatus(): Promise<IncludedStatus> {
  try {
    const url = new URL(process.env["SIRIUS_INCLUDED_STATUS_URL"] ?? "");
    const token = process.env["SIRIUS_INCLUDED_STATUS_TOKEN"]?.trim();
    const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port !== "";
    if (
      !token ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/included/v1/status" ||
      (!loopback && url.protocol !== "https:")
    )
      throw new Error();
    const response = await fetch(url, {
      headers: { authorization: "Bearer " + token, "cache-control": "no-store" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error();
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let body = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 256 * 1024) {
        await reader.cancel();
        throw new Error();
      }
      body += decoder.decode(value, { stream: true });
    }
    return IncludedStatusV1.parse(JSON.parse(body + decoder.decode()));
  } catch {
    throw new Error("Sirius included status unavailable or invalid");
  }
}

export async function includedCostStatus(): Promise<CostProjection[]> {
  const { pools } = await readStatus();
  // Re-read desired state after the request so a concurrent disable wins.
  const desired = inspectManagedProviders();
  const now = Date.now();
  return desired.map((provider) => {
    const pool = pools.find((p) => p.poolId === provider.poolId);
    const aliases = provider.models.flatMap((m) => m.publicModelIds);
    const matched =
      pool?.kind === provider.kind &&
      provider.generation === pool.generation &&
      aliases.length === pool.modelIds.length &&
      aliases.every((alias) => pool.modelIds.includes(alias));
    const available =
      matched &&
      provider.mode !== "DISABLED" &&
      (provider.mode === "CONSERVATIVE_INCLUDED_ONLY") === !!pool.conservative &&
      confirmedPool(pool, now);
    return {
      provider,
      matched,
      available,
      evidence: matched ? evidenceWarning(now, pool.evidenceUntil, pool.expiresAt) : "unknown",
      pool: matched ? { ...pool, available } : null,
    };
  });
}

export async function includedForecast(policy?: ForecastInput): Promise<Forecast[]> {
  const status = await includedCostStatus();
  const now = Date.now();
  return status.map(({ pool, provider }) =>
    pool
      ? forecastPool(pool, now, policy)
      : {
          poolId: provider.poolId,
          generation: provider.generation,
          available: false,
          dailyTargetNanos: "0",
          protectedNanos: "0",
          projectedUnusedNanos: null,
          surplusNanos: "0",
          backgroundNanos: "0",
        },
  );
}

export async function includedCapacity(): Promise<Advisory[]> {
  const status = await includedCostStatus();
  const now = Date.now();
  return status.flatMap(({ pool, provider, available }) =>
    provider.models.flatMap((model) =>
      model.publicModelIds.map(
        (resource): Advisory => ({
          schemaVersion: 1,
          resource,
          protocol: model.protocol,
          revision: provider.generation,
          available:
            available &&
            pool !== null &&
            confirmedPool(pool, now) &&
            pool.availableModelIds?.includes(resource) === true,
          validUntil: available && pool ? Math.min(now + 60000, dispatchableUntil(pool)) : now,
          eligibleForBackgroundWork: false,
          advisoryOnly: true,
        }),
      ),
    ),
  );
}

export function includedAudit(): ReturnType<typeof supervisionAudit> {
  try {
    const path = process.env["LLAMACTL_SIRIUS_SUPERVISION"];
    if (!path || !isAbsolute(path)) throw new Error();
    const st = lstatSync(path);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || st.size > 256 * 1024) throw new Error();
    return supervisionAudit(JSON.parse(readFileSync(path, "utf8")), Date.now());
  } catch {
    throw new Error("Sirius supervision unavailable, invalid or stale");
  }
}

const identity = {
  poolId: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),
  kind: z.enum(["openai", "anthropic"]),
};
const costAmount = z.string().regex(/^\d{1,32}$/);
const costSnapshot = z.strictObject({
  at: z.int().positive(),
  advisoryOnly: z.literal(true),
  reports: z
    .array(
      z.union([
        z.strictObject({
          ...identity,
          state: z.enum(["credential_unavailable", "report_unavailable", "window_unavailable"]),
        }),
        z.strictObject({
          ...identity,
          state: z.enum(["in_flight", "lagging", "aligned", "difference"]),
          start: z.int(),
          end: z.int(),
          costNanos: costAmount,
          localNanos: costAmount,
          deltaNanos: z.string().regex(/^-?\d{1,32}$/),
          paidNanos: z.null(),
          grantBalanceNanos: z.null(),
          refreshedAt: z.int().nullable(),
        }),
      ]),
    )
    .min(1)
    .max(2),
});
export function includedCosts(): z.infer<typeof costSnapshot> {
  const path = process.env["LLAMACTL_SIRIUS_SUPERVISION"];
  if (!path || !isAbsolute(path)) throw new Error("Cost reporting not configured");
  const file = join(dirname(path), "costs.json");
  const st = lstatSync(file);
  if (!st.isFile() || (st.mode & 0o077) !== 0 || st.size > 16384)
    throw new Error("Invalid cost snapshot");
  const report = costSnapshot.parse(JSON.parse(readFileSync(file, "utf8")));
  const age = Date.now() - report.at;
  if (age < 0 || age > 1800000) throw new Error("Stale cost snapshot");
  return report;
}
