/**
 * Part of #519 — residency ranking cache behavior when the clock steps
 * backward. Base-RED expectation: C1-C3 fail by assertion because the
 * pre-fix cache treats the negative elapsed time as fresh; C4 passes and
 * must stay green.
 */
import { describe, expect, test } from "bun:test";

import type { ResidencyStateRecord, ResidencyStoreSnapshot } from "../../src/residency/store.js";

import { createResidencyRankingSource } from "../../src/proxy/residency-ranking.js";
import {
  type NodeRun,
  type NodeRunResidency,
  NodeRunSchema,
} from "../../src/workload/noderun-schema.js";

const NOW = 1_000_000;
const TTL = 5_000;
const STORE_PATH = "/residency/operations.sqlite";
const env = { LLAMACTL_NODE_NAME: "n1" };

function lifecycleRow(model: string, state: ResidencyStateRecord["state"]): ResidencyStateRecord {
  return {
    model,
    group: null,
    state,
    ownerId: "owner",
    incarnation: "inc-1",
    fenceToken: 1,
    version: 1,
    updatedAtMs: NOW,
  };
}

function storeWithLifecycle(lifecycle: ResidencyStateRecord[]): ResidencyStoreSnapshot {
  return {
    path: STORE_PATH,
    present: true,
    nonterminal: [],
    lifecycle,
  };
}

function nodeRun(name: string, residency?: NodeRunResidency, specNode = name): NodeRun {
  return NodeRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name },
    spec: {
      node: specNode,
      ...(residency === undefined ? {} : { residency }),
      infra: [],
    },
  });
}

interface ClockStepRig {
  source: ReturnType<typeof createResidencyRankingSource>;
  counters: { listNodeRuns: number; readStore: number };
  setClock(value: number): void;
  setRuns(value: NodeRun[]): void;
  readBoth(): void;
}

function clockStepRig(initialRuns: NodeRun[]): ClockStepRig {
  let clock = NOW;
  let runs = initialRuns;
  const counters = { listNodeRuns: 0, readStore: 0 };
  const store = storeWithLifecycle([lifecycleRow("w2", "ready")]);
  const source = createResidencyRankingSource({
    env,
    nodeId: "local",
    listNodeRuns: () => {
      counters.listNodeRuns += 1;
      return runs;
    },
    readStore: () => {
      counters.readStore += 1;
      return store;
    },
    now: () => clock,
  });

  return {
    source,
    counters,
    setClock(value: number): void {
      clock = value;
    },
    setRuns(value: NodeRun[]): void {
      runs = value;
    },
    readBoth(): void {
      source.policy();
      source.signals();
    },
  };
}

describe("createResidencyRankingSource clock steps (#519)", () => {
  test("a backward clock step re-reads the NodeRun and the store", () => {
    const rig = clockStepRig([nodeRun("n1", { coldLoadPenaltyMs: 120_000 })]);

    rig.source.policy();
    rig.source.signals();
    expect(rig.counters).toEqual({ listNodeRuns: 1, readStore: 1 });

    rig.setClock(NOW - 60_000);
    rig.source.policy();
    expect(rig.counters).toEqual({ listNodeRuns: 2, readStore: 2 });
  });

  test("a 1 ms backward clock step re-reads the NodeRun and the store", () => {
    const rig = clockStepRig([nodeRun("n1", { coldLoadPenaltyMs: 120_000 })]);

    rig.readBoth();
    expect(rig.counters).toEqual({ listNodeRuns: 1, readStore: 1 });

    rig.setClock(NOW - 1);
    rig.source.policy();
    expect(rig.counters).toEqual({ listNodeRuns: 2, readStore: 2 });
  });

  test("a backward clock step of ttl - 1 ms re-reads the NodeRun and the store", () => {
    const rig = clockStepRig([nodeRun("n1", { coldLoadPenaltyMs: 120_000 })]);

    rig.readBoth();
    expect(rig.counters).toEqual({ listNodeRuns: 1, readStore: 1 });

    rig.setClock(NOW - (TTL - 1));
    rig.source.policy();
    expect(rig.counters).toEqual({ listNodeRuns: 2, readStore: 2 });
  });

  test("a knob edited before a backward step reaches ranking", () => {
    const rig = clockStepRig([nodeRun("n1", { coldLoadPenaltyMs: 120_000 })]);

    expect(rig.source.policy()).toEqual({ coldLoadPenaltyMs: 120_000 });

    rig.setRuns([nodeRun("n1", { residentPreference: 5 })]);
    rig.setClock(NOW - 60_000);
    expect(rig.source.policy()).toEqual({ residentPreference: 5 });
  });

  test("the ttl restarts from the stepped-back read", () => {
    const rig = clockStepRig([nodeRun("n1", { coldLoadPenaltyMs: 120_000 })]);

    rig.readBoth();

    rig.setClock(NOW - 60_000);
    rig.readBoth();
    expect(rig.counters).toEqual({ listNodeRuns: 2, readStore: 2 });

    rig.setClock(NOW - 60_000 + TTL - 1);
    rig.readBoth();
    expect(rig.counters).toEqual({ listNodeRuns: 2, readStore: 2 });

    rig.setClock(NOW - 60_000 + TTL);
    rig.readBoth();
    expect(rig.counters).toEqual({ listNodeRuns: 3, readStore: 3 });
  });

  test("reads inside the ttl share one snapshot", () => {
    const rig = clockStepRig([nodeRun("n1", { coldLoadPenaltyMs: 120_000 })]);

    rig.readBoth();
    rig.readBoth();
    rig.setClock(NOW + TTL - 1);
    rig.readBoth();

    expect(rig.counters).toEqual({ listNodeRuns: 1, readStore: 1 });
  });
});
