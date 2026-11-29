/**
 * #519 — non-finite in-flight lifecycle timestamps must never enter ranking.
 * A NaN row is ignored instead of poisoning expectedLoadMs, switchCostMs,
 * score, or the status read-out; infinities fall back to the default charge.
 */
import { routingCapabilities, routingCatalog, routingRanking } from "@llamactl/core";
import { describe, expect, test } from "bun:test";

import type { ResidencyStateRecord, ResidencyStoreSnapshot } from "../../src/residency/store.js";

import {
  residencyRankingInputs,
  residencyRankingReadout,
} from "../../src/proxy/residency-ranking.js";

const MODEL = "rank/model";
const NOW = 1_000_000;
const D = routingRanking.DEFAULT_RANKING_WEIGHTS.defaultExpectedLoadMs;

function lifecycleRow(
  model: string,
  state: ResidencyStateRecord["state"],
  group: string | null = null,
  updatedAtMs: number = NOW,
): ResidencyStateRecord {
  return {
    model,
    group,
    state,
    ownerId: "owner",
    incarnation: "inc-1",
    fenceToken: 1,
    version: 1,
    updatedAtMs,
  };
}

function opsStore(lifecycle: ResidencyStateRecord[]): ResidencyStoreSnapshot {
  return {
    path: "/residency/operations.sqlite",
    present: true,
    nonterminal: [],
    lastSucceededAtMs: {},
    lifecycle,
  };
}

function wiringAd(workload: string, priority: number): routingCatalog.RouteAdvertisementV1 {
  return {
    schemaVersion: 1,
    routeId: `route/local/${workload}`,
    deploymentId: `deploy/local/${workload}`,
    backendId: `backend/local/${workload}`,
    ownerNodeId: "local",
    publicModelIds: [MODEL],
    upstreamModelId: MODEL,
    backendKind: "local-model",
    transport: "local-http",
    endpoint: "http://127.0.0.1:1",
    capabilities: routingCapabilities.LEGACY_PROXY_CAPABILITIES,
    modelRevision: routingCatalog.UNKNOWN_REVISION,
    deploymentEpoch: routingCatalog.UNKNOWN_REVISION,
    adapterRevision: routingCatalog.UNKNOWN_REVISION,
    policyRevision: routingCatalog.UNKNOWN_REVISION,
    weight: 1,
    draining: false,
    priority,
  };
}

function inputsFor(lifecycle: ResidencyStateRecord[]): ReturnType<typeof residencyRankingInputs> {
  return residencyRankingInputs({
    residency: { coldLoadPenaltyMs: 1000 },
    nodeId: "local",
    nodeName: "n1",
    now: () => NOW,
    store: opsStore(lifecycle),
  });
}

function rankAlone(
  row: ResidencyStateRecord,
  priority = 0,
): routingRanking.RankedCandidate | undefined {
  const workload = row.model;
  const { signals } = inputsFor([row]);
  const cat = routingCatalog.buildRouteCatalog({
    routes: [],
    nodeId: "local",
    now: NOW,
    advertisements: [wiringAd(workload, priority)],
  });
  const candidates = routingCatalog.catalogCandidatesFor(cat, MODEL);
  expect(candidates).toHaveLength(1);
  return routingRanking.rankRouteCandidates(candidates, {
    now: NOW,
    signals,
    policy: { coldLoadPenaltyMs: 1000 },
  })[0];
}

describe("#519 non-finite in-flight load timestamps", () => {
  test("N1: a NaN in-flight timestamp emits no expectedLoadMs override", () => {
    const { signals } = inputsFor([lifecycleRow("w-nan", "loading", null, Number.NaN)]);
    expect(signals.expectedLoadMs?.(wiringAd("w-nan", 0))).toBeUndefined();
  });

  test("N2: a NaN in-flight timestamp keeps the default switch cost and a finite score", () => {
    const row = lifecycleRow("w-nan", "loading", null, Number.NaN);
    const { signals } = inputsFor([row]);
    const cat = routingCatalog.buildRouteCatalog({
      routes: [],
      nodeId: "local",
      now: NOW,
      advertisements: [wiringAd("w-nan", 0)],
    });
    const candidates = routingCatalog.catalogCandidatesFor(cat, MODEL);
    expect(candidates).toHaveLength(1);
    const ranked = routingRanking.rankRouteCandidates(candidates, {
      now: NOW,
      signals,
      policy: { coldLoadPenaltyMs: 1000 },
    });
    expect(Number.isFinite(ranked[0]?.score ?? Number.NaN)).toBe(true);
    expect(ranked[0]?.switchCostMs ?? Number.NaN).toBe(D + 1000);
  });

  test("N3: a NaN row does not disturb a finite in-flight sibling", () => {
    const { signals } = inputsFor([
      lifecycleRow("w-nan", "warming", null, Number.NaN),
      lifecycleRow("w-ok", "loading", null, NOW - 10_000),
    ]);
    expect(signals.expectedLoadMs?.(wiringAd("w-ok", 1))).toBe(D - 10_000);
  });

  test("N4: the readout omits a NaN in-flight row and keeps the finite sibling", () => {
    const readout = residencyRankingReadout({
      residency: { coldLoadPenaltyMs: 1000 },
      lifecycle: [
        lifecycleRow("w-nan", "loading", null, Number.NaN),
        lifecycleRow("w-ok", "loading", null, NOW - 10_000),
      ],
      nowMs: NOW,
    });
    expect(readout?.loadCredited).toEqual([{ model: "w-ok", expectedReadyAtMs: NOW - 10_000 + D }]);
  });

  test("N5: infinite timestamps keep finite costs and no readout credit", () => {
    for (const [workload, updatedAtMs] of [
      ["w-pinf", Number.POSITIVE_INFINITY],
      ["w-ninf", Number.NEGATIVE_INFINITY],
    ] as const) {
      const ranked = rankAlone(lifecycleRow(workload, "loading", null, updatedAtMs));
      expect(ranked?.switchCostMs ?? Number.NaN, workload).toBe(D + 1000);
      expect(Number.isFinite(ranked?.score ?? Number.NaN), workload).toBe(true);
    }

    const readout = residencyRankingReadout({
      residency: { coldLoadPenaltyMs: 1000 },
      lifecycle: [
        lifecycleRow("w-pinf", "loading", null, Number.POSITIVE_INFINITY),
        lifecycleRow("w-ninf", "loading", null, Number.NEGATIVE_INFINITY),
      ],
      nowMs: NOW,
    });
    expect(readout?.loadCredited).toEqual([]);
  });
});
