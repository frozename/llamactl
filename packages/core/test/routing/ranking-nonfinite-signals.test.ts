/**
 * #519 — non-finite and negative ranking signals. Signal callbacks and
 * weights are operator/node inputs at the routing boundary; ranking must
 * clamp invalid values to the documented defaults before they can poison
 * scores or freeze candidate ordering through NaN comparators.
 */
import { describe, expect, test } from "bun:test";

import * as routingCapabilities from "../../src/routing/capabilities.js";
import * as routingCatalog from "../../src/routing/catalog.js";
import * as routingRanking from "../../src/routing/ranking.js";

const MODEL = "rank/model";
const NOW = 1_000_000;

type AdOverrides = Partial<routingCatalog.RouteAdvertisementV1>;

function rankAd(
  workload: string,
  priority: number,
  over: AdOverrides = {},
): routingCatalog.RouteAdvertisementV1 {
  return {
    schemaVersion: 1,
    routeId: `route/local/${workload}`,
    deploymentId: `deploy/local/${workload}`,
    backendId: `backend/local/${workload}`,
    ownerNodeId: "local",
    publicModelIds: [MODEL],
    upstreamModelId: MODEL,
    backendKind: "local-model",
    transport: "worker-rpc",
    endpoint: "http://127.0.0.1:1",
    capabilities: routingCapabilities.LEGACY_PROXY_CAPABILITIES,
    modelRevision: routingCatalog.UNKNOWN_REVISION,
    deploymentEpoch: routingCatalog.UNKNOWN_REVISION,
    adapterRevision: routingCatalog.UNKNOWN_REVISION,
    policyRevision: routingCatalog.UNKNOWN_REVISION,
    weight: 1,
    draining: false,
    priority,
    ...over,
  };
}

function candidatesFor(
  ads: readonly routingCatalog.RouteAdvertisementV1[],
): routingCatalog.RouteCandidate[] {
  const catalog = routingCatalog.buildRouteCatalog({
    routes: [],
    nodeId: "local",
    now: NOW,
    advertisements: ads,
  });
  const candidates = routingCatalog.catalogCandidatesFor(catalog, MODEL);
  expect(candidates).toHaveLength(ads.length);
  return candidates;
}

function entry(
  ranked: readonly routingRanking.RankedCandidate[],
  deploymentId: string,
): routingRanking.RankedCandidate | undefined {
  return ranked.find((r) => r.candidate.advertisement.deploymentId === deploymentId);
}

describe("#519 non-finite and negative ranking signals", () => {
  test("R1: a NaN expected load falls back to the default cold-load cost", () => {
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/b"]),
      expectedLoadMs: (ad) => (ad.deploymentId === "deploy/local/a" ? NaN : undefined),
    };
    const ranked = routingRanking.rankRouteCandidates(candidates, { now: NOW, signals });
    const a = entry(ranked, "deploy/local/a");
    expect(a?.switchCostMs).toBe(60_000);
    expect(a?.score).toBe(30_000);
    expect(Number.isFinite(a?.score)).toBe(true);
  });

  test("R2: a NaN expected load does not freeze the cold candidate ahead of a resident peer", () => {
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/b"]),
      expectedLoadMs: (ad) => (ad.deploymentId === "deploy/local/a" ? NaN : undefined),
    };
    const picked = routingRanking.pickRouteCandidate(candidates, { now: NOW, signals });
    expect(picked?.advertisement.deploymentId).toBe("deploy/local/b");
  });

  test("R3: a negative expected load falls back to the default cold-load cost", () => {
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/b"]),
      expectedLoadMs: (ad) => (ad.deploymentId === "deploy/local/a" ? -1_000_000_000 : undefined),
    };
    const ranked = routingRanking.rankRouteCandidates(candidates, { now: NOW, signals });
    expect(entry(ranked, "deploy/local/a")?.switchCostMs).toBe(60_000);
    const picked = routingRanking.pickRouteCandidate(candidates, { now: NOW, signals });
    expect(picked?.advertisement.deploymentId).toBe("deploy/local/b");
  });

  test("R4: a NaN drain cost is ignored", () => {
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/b"]),
      drainMs: (ad) => (ad.deploymentId === "deploy/local/a" ? NaN : undefined),
    };
    const ranked = routingRanking.rankRouteCandidates(candidates, { now: NOW, signals });
    expect(entry(ranked, "deploy/local/a")?.switchCostMs).toBe(60_000);
  });

  test("R5: a negative drain cost is ignored", () => {
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/b"]),
      drainMs: (ad) => (ad.deploymentId === "deploy/local/a" ? -50_000 : undefined),
    };
    const ranked = routingRanking.rankRouteCandidates(candidates, { now: NOW, signals });
    expect(entry(ranked, "deploy/local/a")?.switchCostMs).toBe(60_000);
  });

  test("R6: an unbounded cooldown ranks last; NaN and -Infinity cooldowns cost nothing", () => {
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1), rankAd("c", 2)]);
    const signals: routingRanking.RankingSignals = {
      cooldownUntil: (ad) => {
        if (ad.deploymentId === "deploy/local/a") return Number.POSITIVE_INFINITY;
        if (ad.deploymentId === "deploy/local/b") return NaN;
        if (ad.deploymentId === "deploy/local/c") return Number.NEGATIVE_INFINITY;
        return undefined;
      },
    };
    const ranked = routingRanking.rankRouteCandidates(candidates, { now: NOW, signals });
    const a = entry(ranked, "deploy/local/a");
    expect(a?.switchCostMs).toBe(routingRanking.UNBOUNDED_COOLDOWN_COST_MS);
    expect(a?.score).toBe(90_000 - routingRanking.UNBOUNDED_COOLDOWN_COST_MS);
    expect(Number.isFinite(a?.score)).toBe(true);
    expect(entry(ranked, "deploy/local/b")?.switchCostMs).toBe(0);
    expect(entry(ranked, "deploy/local/b")?.score).toBe(90_000);
    expect(entry(ranked, "deploy/local/c")?.switchCostMs).toBe(0);
    expect(entry(ranked, "deploy/local/c")?.score).toBe(90_000);
    expect(ranked.map((r) => r.candidate.advertisement.deploymentId)).toEqual([
      "deploy/local/b",
      "deploy/local/c",
      "deploy/local/a",
    ]);
    const picked = routingRanking.pickRouteCandidate(candidates, { now: NOW, signals });
    expect(picked?.advertisement.deploymentId).toBe("deploy/local/b");
  });

  test("R6b: a huge finite cooldown never ranks behind an unbounded one", () => {
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      cooldownUntil: (ad) =>
        ad.deploymentId === "deploy/local/a" ? Number.MAX_VALUE : Number.POSITIVE_INFINITY,
    };
    const ranked = routingRanking.rankRouteCandidates(candidates, { now: NOW, signals });
    expect(entry(ranked, "deploy/local/a")?.switchCostMs).toBe(
      routingRanking.UNBOUNDED_COOLDOWN_COST_MS,
    );
    expect(ranked.every((r) => Number.isFinite(r.score))).toBe(true);
    const picked = routingRanking.pickRouteCandidate(candidates, { now: NOW, signals });
    expect(picked?.advertisement.deploymentId).toBe("deploy/local/a");
  });

  test("R7: a non-finite ranking instant contributes no cooldown cost", () => {
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      cooldownUntil: (ad) => (ad.deploymentId === "deploy/local/a" ? NOW + 5_000 : undefined),
    };
    const ranked = routingRanking.rankRouteCandidates(candidates, { now: NaN, signals });
    const a = entry(ranked, "deploy/local/a");
    expect(a?.switchCostMs).toBe(0);
    expect(a?.score).toBe(90_000);
  });

  test("R8: non-finite and negative weights fall back to the ranking defaults", () => {
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/b"]),
    };
    const weights = { msPerQualityPoint: NaN, defaultExpectedLoadMs: -5 };
    const ranked = routingRanking.rankRouteCandidates(candidates, {
      now: NOW,
      signals,
      weights,
    });
    expect(entry(ranked, "deploy/local/b")?.score).toBe(90_000);
    expect(entry(ranked, "deploy/local/a")?.switchCostMs).toBe(60_000);
    expect(entry(ranked, "deploy/local/a")?.score).toBe(30_000);
    const picked = routingRanking.pickRouteCandidate(candidates, {
      now: NOW,
      signals,
      weights,
    });
    expect(picked?.advertisement.deploymentId).toBe("deploy/local/b");
  });

  test("G1 guard: finite signals keep their exact scores", () => {
    // Guard: this passes both before and after the fix, pinning that finite
    // inputs are not clamped or rounded while invalid inputs are repaired.
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/b"]),
      expectedLoadMs: (ad) => (ad.deploymentId === "deploy/local/a" ? 5_000 : undefined),
      drainMs: (ad) => (ad.deploymentId === "deploy/local/a" ? 2_000 : undefined),
      cooldownUntil: (ad) => (ad.deploymentId === "deploy/local/a" ? NOW + 3_000 : undefined),
    };
    const policy = { coldLoadPenaltyMs: 1_000, residentPreference: 0 };
    const ranked = routingRanking.rankRouteCandidates(candidates, {
      now: NOW,
      signals,
      policy,
    });
    const a = entry(ranked, "deploy/local/a");
    const b = entry(ranked, "deploy/local/b");
    expect(a?.switchCostMs).toBe(11_000);
    expect(a?.score).toBe(79_000);
    expect(b?.switchCostMs).toBe(0);
    expect(b?.score).toBe(90_000);
  });

  test("G1 guard: a finite zero quality weight is honoured", () => {
    // Guard: zero is a finite operator override, not a missing weight, so the
    // negative switch cost must surface exactly in the score.
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/b"]),
      expectedLoadMs: (ad) => (ad.deploymentId === "deploy/local/a" ? 5_000 : undefined),
      drainMs: (ad) => (ad.deploymentId === "deploy/local/a" ? 2_000 : undefined),
      cooldownUntil: (ad) => (ad.deploymentId === "deploy/local/a" ? NOW + 3_000 : undefined),
    };
    const ranked = routingRanking.rankRouteCandidates(candidates, {
      now: NOW,
      signals,
      weights: { msPerQualityPoint: 0 },
      policy: { coldLoadPenaltyMs: 1_000, residentPreference: 0 },
    });
    expect(entry(ranked, "deploy/local/a")?.score).toBe(-11_000);
  });

  test("G1 guard: a finite defaultExpectedLoadMs override is honoured", () => {
    // Guard: every RankingWeights field must reach the resolved weights, so a
    // valid finite default-load override replaces the 60s default exactly.
    const candidates = candidatesFor([rankAd("a", 0), rankAd("b", 1)]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/b"]),
    };
    const ranked = routingRanking.rankRouteCandidates(candidates, {
      now: NOW,
      signals,
      weights: { defaultExpectedLoadMs: 10_000 },
    });
    const a = entry(ranked, "deploy/local/a");
    expect(a?.switchCostMs).toBe(10_000);
    expect(a?.score).toBe(80_000);
    expect(entry(ranked, "deploy/local/b")?.score).toBe(90_000);
  });
});
