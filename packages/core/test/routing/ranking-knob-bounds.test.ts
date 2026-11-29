/**
 * #519 - finite but very large residentPreference / coldLoadPenaltyMs /
 * msPerQualityPoint / drainMs must keep ranking scores finite and keep
 * qualification stage ordering.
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

  const STAGED = ["prod", "val", "cand"];
  const STAGED_IDS = STAGED.map((w) => `deploy/local/${w}`);

  function stagedCandidates(): routingCatalog.RouteCandidate[] {
    return candidatesFor([
      rankAd("cand", 0, { qualification: { stage: "candidate" } }),
      rankAd("val", 1, { qualification: { stage: "validated" } }),
      rankAd("prod", 2, { qualification: { stage: "production" } }),
    ]);
  }

  function expectStageOrder(ranked: readonly routingRanking.RankedCandidate[]): void {
    expect(ranked.map((r) => r.candidate.advertisement.deploymentId)).toEqual(STAGED_IDS);
    expect(ranked.every((r) => Number.isFinite(r.score))).toBe(true);
    const [prod, val, cand] = ranked.map((r) => r.score);
    expect((prod ?? NaN) > (val ?? NaN)).toBe(true);
    expect((val ?? NaN) > (cand ?? NaN)).toBe(true);
  }

  for (const msPerQualityPoint of [1e300, Number.MAX_VALUE]) {
    test(`M1: msPerQualityPoint ${String(msPerQualityPoint)} keeps resident stage order`, () => {
      const signals: routingRanking.RankingSignals = { resident: new Set(STAGED_IDS) };
      const ranked = routingRanking.rankRouteCandidates(stagedCandidates(), {
        now: NOW,
        signals,
        weights: { msPerQualityPoint },
        policy: { residentPreference: 1 },
      });
      expectStageOrder(ranked);
      expect(entry(ranked, "deploy/local/prod")?.score).toBe(
        4 * routingRanking.RANKING_TERM_CAP_MS,
      );
    });

    test(`M2: msPerQualityPoint ${String(msPerQualityPoint)} keeps cold stage order`, () => {
      const signals: routingRanking.RankingSignals = { resident: new Set<string>() };
      const ranked = routingRanking.rankRouteCandidates(stagedCandidates(), {
        now: NOW,
        signals,
        weights: { msPerQualityPoint },
      });
      expectStageOrder(ranked);
      expect(entry(ranked, "deploy/local/cand")?.score).toBe(
        routingRanking.RANKING_TERM_CAP_MS - 60_000,
      );
    });
  }

  test("M3: a huge drainMs keeps cold scores finite and stage ordered", () => {
    const signals: routingRanking.RankingSignals = {
      resident: new Set<string>(),
      drainMs: () => 1e300,
    };
    const ranked = routingRanking.rankRouteCandidates(stagedCandidates(), { now: NOW, signals });
    expectStageOrder(ranked);
    for (const r of ranked) {
      expect(r.switchCostMs).toBe(60_000 + routingRanking.RANKING_TERM_CAP_MS);
    }
  });

  test("M4: a huge coldLoadPenaltyMs saturates switchCostMs at the cap", () => {
    const signals: routingRanking.RankingSignals = { resident: new Set<string>() };
    const ranked = routingRanking.rankRouteCandidates(stagedCandidates(), {
      now: NOW,
      signals,
      policy: { coldLoadPenaltyMs: 1e300 },
    });
    expectStageOrder(ranked);
    for (const r of ranked) {
      expect(r.switchCostMs).toBe(routingRanking.RANKING_TERM_CAP_MS);
    }
    expect(entry(ranked, "deploy/local/prod")?.score).toBe(
      90_000 - routingRanking.RANKING_TERM_CAP_MS,
    );
  });

  test("M5: a huge residentPreference saturates the resident bonus at the cap", () => {
    const signals: routingRanking.RankingSignals = { resident: new Set(STAGED_IDS) };
    const ranked = routingRanking.rankRouteCandidates(stagedCandidates(), {
      now: NOW,
      signals,
      policy: { residentPreference: 1e305 },
    });
    expectStageOrder(ranked);
    expect(entry(ranked, "deploy/local/prod")?.score).toBe(
      90_000 + routingRanking.RANKING_TERM_CAP_MS,
    );
    expect(entry(ranked, "deploy/local/cand")?.score).toBe(
      30_000 + routingRanking.RANKING_TERM_CAP_MS,
    );
  });

  test("M6: every term saturated still orders cold candidates by stage at 1 ms per point", () => {
    const signals: routingRanking.RankingSignals = {
      resident: new Set<string>(),
      expectedLoadMs: () => Number.MAX_VALUE,
      drainMs: () => Number.MAX_VALUE,
      cooldownUntil: () => Number.POSITIVE_INFINITY,
    };
    const ranked = routingRanking.rankRouteCandidates(stagedCandidates(), {
      now: NOW,
      signals,
      weights: { msPerQualityPoint: 1 },
      policy: { coldLoadPenaltyMs: Number.MAX_VALUE },
    });
    expectStageOrder(ranked);
    for (const r of ranked) {
      expect(r.switchCostMs).toBe(3 * routingRanking.RANKING_TERM_CAP_MS);
    }
  });

  test("M7: a saturated bonus and cooldown still order residents by stage at 1 ms per point", () => {
    const signals: routingRanking.RankingSignals = {
      resident: new Set(STAGED_IDS),
      cooldownUntil: () => Number.POSITIVE_INFINITY,
    };
    const ranked = routingRanking.rankRouteCandidates(stagedCandidates(), {
      now: NOW,
      signals,
      weights: { msPerQualityPoint: 1 },
      policy: { residentPreference: Number.MAX_VALUE },
    });
    expectStageOrder(ranked);
    expect(ranked.map((r) => r.score)).toEqual([3, 2, 1]);
  });

  test("M8: fractional near-cap costs keep stage order at 1 ms per point", () => {
    const signals: routingRanking.RankingSignals = {
      resident: new Set<string>(),
      expectedLoadMs: () => routingRanking.RANKING_TERM_CAP_MS - 0.25,
      drainMs: () => routingRanking.RANKING_TERM_CAP_MS - 0.125,
      cooldownUntil: () => NOW + routingRanking.RANKING_TERM_CAP_MS - 0.375,
    };
    const ranked = routingRanking.rankRouteCandidates(stagedCandidates(), {
      now: NOW,
      signals,
      weights: { msPerQualityPoint: 1 },
    });
    expectStageOrder(ranked);
  });
});
