/**
 * #519 - finite but very large residentPreference / coldLoadPenaltyMs must keep
 * ranking scores finite and keep qualification stage ordering.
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

describe("#519 bounded residency ranking knobs", () => {
  test("K1: a huge residentPreference keeps resident scores finite", () => {
    const candidates = candidatesFor([
      rankAd("a", 0, { qualification: { stage: "candidate" } }),
      rankAd("b", 1),
    ]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/a", "deploy/local/b"]),
    };
    const policy = { residentPreference: 1e305 };
    const ranked = routingRanking.rankRouteCandidates(candidates, {
      now: NOW,
      signals,
      policy,
    });
    const a = entry(ranked, "deploy/local/a");
    const b = entry(ranked, "deploy/local/b");
    expect(Number.isFinite(a?.score ?? NaN)).toBe(true);
    expect(Number.isFinite(b?.score ?? NaN)).toBe(true);
  });

  test("K2: a huge residentPreference still orders residents by qualification", () => {
    const candidates = candidatesFor([
      rankAd("a", 0, { qualification: { stage: "candidate" } }),
      rankAd("b", 1),
    ]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/a", "deploy/local/b"]),
    };
    const policy = { residentPreference: 1e305 };
    const ranked = routingRanking.rankRouteCandidates(candidates, {
      now: NOW,
      signals,
      policy,
    });
    const picked = routingRanking.pickRouteCandidate(candidates, {
      now: NOW,
      signals,
      policy,
    });
    expect(picked?.advertisement.deploymentId).toBe("deploy/local/b");
    expect(
      (entry(ranked, "deploy/local/b")?.score ?? NaN) >
        (entry(ranked, "deploy/local/a")?.score ?? NaN),
    ).toBe(true);
  });

  test("K3: Number.MAX_VALUE residentPreference stays finite", () => {
    const candidates = candidatesFor([
      rankAd("a", 0, { qualification: { stage: "candidate" } }),
      rankAd("b", 1),
    ]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/a", "deploy/local/b"]),
    };
    const policy = { residentPreference: Number.MAX_VALUE };
    const ranked = routingRanking.rankRouteCandidates(candidates, {
      now: NOW,
      signals,
      policy,
    });
    const a = entry(ranked, "deploy/local/a");
    const b = entry(ranked, "deploy/local/b");
    expect(Number.isFinite(a?.score ?? NaN)).toBe(true);
    expect(Number.isFinite(b?.score ?? NaN)).toBe(true);
    expect(ranked.at(0)?.candidate.advertisement.deploymentId).toBe("deploy/local/b");
  });

  test("K4: a huge coldLoadPenaltyMs still orders cold candidates by qualification", () => {
    const candidates = candidatesFor([
      rankAd("a", 0, { qualification: { stage: "candidate" } }),
      rankAd("b", 1),
    ]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set<string>(),
    };
    const policy = { coldLoadPenaltyMs: 1e300 };
    const ranked = routingRanking.rankRouteCandidates(candidates, {
      now: NOW,
      signals,
      policy,
    });
    const picked = routingRanking.pickRouteCandidate(candidates, {
      now: NOW,
      signals,
      policy,
    });
    const a = entry(ranked, "deploy/local/a");
    const b = entry(ranked, "deploy/local/b");
    expect(picked?.advertisement.deploymentId).toBe("deploy/local/b");
    expect((b?.score ?? NaN) > (a?.score ?? NaN)).toBe(true);
    expect(Number.isFinite(a?.switchCostMs ?? NaN)).toBe(true);
    expect(Number.isFinite(b?.switchCostMs ?? NaN)).toBe(true);
    expect(Number.isFinite(a?.score ?? NaN)).toBe(true);
    expect(Number.isFinite(b?.score ?? NaN)).toBe(true);
  });

  test("G1: finite residency knobs keep their exact scores", () => {
    const candidates = candidatesFor([
      rankAd("a", 0, { qualification: { stage: "candidate" } }),
      rankAd("b", 1),
    ]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/b"]),
    };
    const policy = { residentPreference: 2, coldLoadPenaltyMs: 5_000 };
    const ranked = routingRanking.rankRouteCandidates(candidates, {
      now: NOW,
      signals,
      policy,
    });
    const a = entry(ranked, "deploy/local/a");
    const b = entry(ranked, "deploy/local/b");
    expect(a?.switchCostMs).toBe(65_000);
    expect(a?.score).toBe(-35_000);
    expect(b?.switchCostMs).toBe(0);
    expect(b?.score).toBe(150_000);
  });

  test("G2: the default policy keeps exact cold-candidate scores", () => {
    const candidates = candidatesFor([
      rankAd("a", 0, { qualification: { stage: "candidate" } }),
      rankAd("b", 1),
    ]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set<string>(),
    };
    const ranked = routingRanking.rankRouteCandidates(candidates, { now: NOW, signals });
    expect(entry(ranked, "deploy/local/a")?.score).toBe(-30_000);
    expect(entry(ranked, "deploy/local/b")?.score).toBe(30_000);
  });

  test("G3: a resident candidate still ranks ahead with a huge preference", () => {
    const candidates = candidatesFor([
      rankAd("a", 0, { qualification: { stage: "candidate" } }),
      rankAd("b", 1),
    ]);
    const signals: routingRanking.RankingSignals = {
      resident: new Set(["deploy/local/a"]),
    };
    const policy = { residentPreference: 1e305 };
    const picked = routingRanking.pickRouteCandidate(candidates, {
      now: NOW,
      signals,
      policy,
    });
    expect(picked?.advertisement.deploymentId).toBe("deploy/local/a");
  });
});
