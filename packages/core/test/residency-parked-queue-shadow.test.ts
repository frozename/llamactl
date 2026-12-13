import { expect, test } from "bun:test";

import {
  compareParkedQueueReplay,
  type ParkedQueueReplay,
  type ParkedReplayRequest,
} from "../src/residency/parked-queue-shadow.js";

const limits = {
  maxSwitchWaitMs: 30,
  maxOvertakes: 2,
  starvationBoundMs: 50,
  maxQueuedPerOwner: 32,
  maxInFlightPerPrincipal: 16,
  maxQueuedPerProfile: 8,
  maxQueuedWorkMsPerProfile: 50,
};

function request(id: string, changes: Partial<ParkedReplayRequest> = {}): ParkedReplayRequest {
  return {
    id,
    ownerNodeId: "owner",
    principal: "principal",
    ordering: { kind: "independent" },
    profile: "resident",
    priority: "interactive",
    arrivedAtMs: 0,
    parkedAtMs: 0,
    retryAtMs: 0,
    firstResponseDeadlineMs: 100,
    completionDeadlineMs: 110,
    estimatedSwitchMs: 5,
    estimatedFirstTokenMs: 2,
    estimatedExecutionMs: 4,
    actualSwitchMs: 5,
    actualFirstTokenMs: 2,
    actualExecutionMs: 4,
    ...changes,
  };
}

function replay(
  requests: ParkedReplayRequest[],
  owner: Partial<ParkedQueueReplay["owners"][number]> = {},
): ParkedQueueReplay {
  return {
    requests,
    limits,
    owners: [
      {
        ownerNodeId: "owner",
        availableAtMs: 0,
        residency: { profile: "resident", verifiedUntilMs: 100 },
        ...owner,
      },
    ],
  };
}

test("compares frozen arrivals and bounds verified resident overtakes by count", () => {
  const input = replay([
    request("cold", { profile: "cold" }),
    request("first"),
    request("second"),
    request("third"),
  ]);
  const result = compareParkedQueueReplay(input);
  expect(result).toEqual(compareParkedQueueReplay(input));
  expect(result.baseline.dispatches.map(({ id }) => id)).toEqual([
    "cold",
    "first",
    "second",
    "third",
  ]);
  expect(result.proposed.dispatches.map(({ id }) => id)).toEqual([
    "first",
    "second",
    "cold",
    "third",
  ]);
  expect(result.proposed.dispatches.find(({ id }) => id === "cold")?.switchAtMs).toBe(8);
  expect(result.proposed.accepted).toBe(4);
});

test("resident arrivals on other gateways cannot move a cold deadline reservation", () => {
  const arrivals = Array.from({ length: 10 }, (_, index) =>
    request(`warm-${String(index)}`, {
      gatewayId: index % 2 === 0 ? "gateway-1" : "gateway-2",
      arrivedAtMs: index + 1,
      parkedAtMs: index + 1,
      retryAtMs: index + 1,
    }),
  );
  const result = compareParkedQueueReplay(
    replay(
      [
        request("cold", {
          gatewayId: "gateway-3",
          profile: "cold",
          retryAtMs: 10,
          firstResponseDeadlineMs: 17,
        }),
        ...arrivals,
      ],
      { availableAtMs: 3 },
    ),
  );
  // 17 - 5 ms load/readiness - 2 ms prefill = 10 ms latest switch start.
  const cold = result.proposed.dispatches.find(({ id }) => id === "cold");
  expect(cold?.switchAtMs).toBe(10);
  expect(cold).toMatchObject({
    startedAtMs: 10,
    switchAtMs: 10,
    switchCutoffMs: 10,
    firstTokenAtMs: 17,
  });
  expect(result.baseline.dispatches.find(({ id }) => id === "cold")).toMatchObject({
    switchAtMs: 11,
    switchCutoffMs: 10,
    firstTokenAtMs: 18,
  });
  expect(result.baseline).toMatchObject({
    accepted: 11,
    switches: 2,
    switchCutoffMisses: 1,
    firstResponseMisses: 1,
  });
  expect(result.proposed).toMatchObject({
    accepted: 2,
    switches: 1,
    switchCutoffMisses: 0,
    firstResponseMisses: 0,
  });
  const refusals = result.proposed.outcomes.filter((row) => row.outcome === "overload");
  expect(refusals).toHaveLength(9);
  expect(refusals.every((row) => row.terminalErrorLatencyMs === 0)).toBe(true);
  expect(result.proposed.outcomes.find(({ id }) => id === "warm-3")).toMatchObject({
    outcome: "overload",
    atMs: 4,
  });
});

test("a preexisting long stream keeps its occupation while infeasible work fails in bounded time", () => {
  const result = compareParkedQueueReplay(
    replay(
      [
        request("cold", { profile: "cold", firstResponseDeadlineMs: 21 }),
        request("feasible", { profile: "cold", arrivedAtMs: 2, parkedAtMs: 2, retryAtMs: 2 }),
      ],
      { availableAtMs: 40 },
    ),
  );
  expect(result.proposed.outcomes.find(({ id }) => id === "cold")).toMatchObject({
    outcome: "timeout",
    atMs: 0,
  });
  expect(result.proposed.dispatches).toHaveLength(1);
  expect(result.proposed.dispatches[0]).toMatchObject({
    id: "feasible",
    startedAtMs: 40,
    switchCutoffMs: 32,
  });
  expect(result.proposed.switchCutoffMisses).toBe(1);
  expect(result.baseline.dispatches[0]).toMatchObject({ id: "feasible", switchCutoffMs: 32 });
  expect(result.baseline.switchCutoffMisses).toBe(1);
});

test("legacy and pinned heads block overtaking and stale resident evidence disables it", () => {
  for (const first of [
    request("barrier", { profile: "cold", ordering: undefined }),
    request("barrier", { profile: "cold", pinned: true }),
  ]) {
    const result = compareParkedQueueReplay(replay([first, request("incumbent")]));
    expect(result.proposed.dispatches.map(({ id }) => id)).toEqual(["barrier", "incumbent"]);
    expect(result.baseline.dispatches[0]?.switchCutoffMs).toBeUndefined();
  }
  const stale = compareParkedQueueReplay(
    replay([request("cold", { profile: "cold" }), request("incumbent")], {
      residency: { profile: "resident", verifiedUntilMs: 0 },
    }),
  );
  expect(stale.proposed.dispatches.map(({ id }) => id)).toEqual(["cold", "incumbent"]);
  expect(stale.proposed.missingResidency).toBeGreaterThan(0);
  expect(stale.baseline.dispatches[0]?.switchCutoffMs).toBeUndefined();
});

test("principal-scoped sequence successors wait through cancellation and settlement", () => {
  const ordering = { kind: "sequence", key: "shared" } as const;
  const result = compareParkedQueueReplay(
    replay([
      request("first", { ordering, cancelAtMs: 5, retryAtMs: 10, profile: "cold" }),
      request("tool-result", { ordering, priority: "interactive" }),
      request("other-principal", { ordering, principal: "other-principal" }),
      request("last", { ordering }),
    ]),
  );
  expect(result.proposed.dispatches.map(({ id, startedAtMs }) => [id, startedAtMs])).toEqual([
    ["other-principal", 0],
    ["tool-result", 5],
    ["last", 9],
  ]);
  expect(result.proposed.outcomes.find(({ id }) => id === "first")).toMatchObject({
    outcome: "cancelled",
    atMs: 5,
  });
});

test("queued work budget rejects sustained same-profile demand before its count backstop", () => {
  const result = compareParkedQueueReplay(
    replay(
      [
        request("large-1", { estimatedExecutionMs: 30 }),
        request("large-2", { estimatedExecutionMs: 30 }),
      ],
      { availableAtMs: 1 },
    ),
  );
  expect(result.proposed.outcomes.find(({ id }) => id === "large-2")).toMatchObject({
    outcome: "overload",
    atMs: 0,
  });
  expect(result.baseline.accepted).toBe(2);
});

test("classifies late nonstream completion separately from first token", () => {
  const result = compareParkedQueueReplay(
    replay([request("slow", { completionDeadlineMs: 10, actualExecutionMs: 12 })]),
  );
  expect(result.proposed.dispatches[0]).toMatchObject({
    firstTokenLatencyMs: 2,
    completionLatencyMs: 12,
  });
  expect(result.proposed).toMatchObject({
    accepted: 1,
    firstResponseMisses: 0,
    completionMisses: 1,
  });
});

test("a failed switch holds the owner until settlement and never serves or repeats", () => {
  const failed = request("failed", { profile: "cold", switchFails: true });
  const result = compareParkedQueueReplay(
    replay([
      failed,
      { ...failed, arrivedAtMs: 1, parkedAtMs: 1, retryAtMs: 1 },
      request("next", { arrivedAtMs: 2, parkedAtMs: 2, retryAtMs: 2 }),
    ]),
  );
  expect(result.proposed.dispatches.map(({ id, startedAtMs }) => [id, startedAtMs])).toEqual([
    ["failed", 0],
    ["next", 5],
  ]);
  expect(result.proposed.outcomes[0]).toMatchObject({
    id: "failed",
    outcome: "switch-failed",
    terminalErrorLatencyMs: 5,
  });
  expect(result.proposed.accepted).toBe(1);
});

test("an active sequence counts toward its principal limit until it settles", () => {
  const ordering = { kind: "sequence", key: "conversation" } as const;
  const input = replay([
    request("active", { ordering, actualExecutionMs: 20, cancelAtMs: 5 }),
    request("next", { ordering, arrivedAtMs: 8, parkedAtMs: 8, retryAtMs: 8 }),
  ]);
  const result = compareParkedQueueReplay({
    ...input,
    limits: { ...limits, maxInFlightPerPrincipal: 1 },
  });
  expect(result.proposed.outcomes.find(({ id }) => id === "next")).toMatchObject({
    outcome: "overload",
    atMs: 8,
  });
  expect(result.proposed.outcomes.find(({ id }) => id === "active")).toMatchObject({
    outcome: "completed",
    atMs: 20,
  });
});

test("rejects an unsupported cross-owner sequence instead of claiming ordered replay", () => {
  const ordering = { kind: "sequence", key: "conversation" } as const;
  const input = replay([
    request("first", { ordering }),
    request("second", { ordering, ownerNodeId: "another-owner" }),
  ]);
  expect(() =>
    compareParkedQueueReplay({
      ...input,
      owners: [...input.owners, { ownerNodeId: "another-owner", availableAtMs: 0 }],
    }),
  ).toThrow("sequence spans owners");
});

test("protects an earlier compatible cold reservation when a different switch would exhaust it", () => {
  const result = compareParkedQueueReplay(
    replay([
      request("fifo", {
        profile: "slow-cold",
        estimatedSwitchMs: 8,
        actualSwitchMs: 8,
        actualExecutionMs: 5,
      }),
      request("protected", { profile: "other-cold", firstResponseDeadlineMs: 14 }),
    ]),
  );
  expect(result.baseline.dispatches.map(({ id }) => id)).toEqual(["fifo", "protected"]);
  expect(result.proposed.dispatches.map(({ id }) => id)).toEqual(["protected", "fifo"]);
  expect(result.proposed.dispatches[0]).toMatchObject({ switchAtMs: 0, switchCutoffMs: 7 });
});

test("a frozen independent batch avoids redundant switches", () => {
  const result = compareParkedQueueReplay(
    replay([
      request("cold-first", { profile: "cold" }),
      request("incumbent"),
      request("cold-last", { profile: "cold" }),
    ]),
  );
  expect(result.baseline).toMatchObject({ switches: 3, accepted: 3 });
  expect(result.proposed).toMatchObject({ switches: 1, accepted: 3 });
});

test("rejects nonfinite and negative owner timing evidence", () => {
  for (const time of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() =>
      compareParkedQueueReplay(replay([request("request")], { availableAtMs: time })),
    ).toThrow("invalid replay owner timing");
    expect(() =>
      compareParkedQueueReplay(
        replay([request("request")], {
          residency: { profile: "resident", verifiedUntilMs: time },
        }),
      ),
    ).toThrow("invalid replay owner timing");
  }
});

test("the unchanged park deadline stops a retry even when the response budget remains", () => {
  const result = compareParkedQueueReplay(
    replay([
      request("too-late", {
        arrivedAtMs: 5,
        parkedAtMs: 12,
        parkDeadlineMs: 20,
        retryAtMs: 21,
      }),
    ]),
  );
  expect(result.baseline.dispatches).toHaveLength(0);
  expect(result.baseline.outcomes[0]).toMatchObject({
    id: "too-late",
    outcome: "timeout",
    atMs: 20,
    terminalErrorLatencyMs: 15,
  });
  expect(result.proposed.dispatches).toHaveLength(0);
});

test("missing service estimates prevent otherwise permitted resident overtakes", () => {
  const incumbent = request("incumbent");
  delete incumbent.estimatedExecutionMs;
  const result = compareParkedQueueReplay(
    replay([request("cold", { profile: "cold" }), incumbent]),
  );
  expect(result.proposed.dispatches.map(({ id }) => id)).toEqual(["cold"]);
  expect(result.proposed.outcomes.find(({ id }) => id === "incumbent")).toMatchObject({
    outcome: "overload",
    atMs: 0,
  });
  expect(result.proposed.missingServiceEstimate).toBe(1);
});
