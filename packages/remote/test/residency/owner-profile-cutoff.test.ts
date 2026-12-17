import type { LocalEngineDemand } from "@llamactl/core/residency/engine-forwarder";

import { expect, spyOn, test } from "bun:test";

import {
  residencyApplyProfileRefusal,
  type ResidencyApplyProfileResult,
} from "../../src/residency/apply-profile.js";
import {
  type OwnerCutoffHead,
  type OwnerCutoffWork,
  OwnerProfileCutoff,
} from "../../src/residency/owner-profile-cutoff.js";

function head(parkedAtMs = Date.now()): OwnerCutoffHead {
  return {
    requestId: "oldest-compatible-head",
    independent: true,
    from: "resident",
    to: "cold",
    expectedOperationId: "current-selected-operation",
    parkedAtMs,
    firstResponseDeadlineMs: parkedAtMs + 1000,
    switchMs: 100,
    readinessMs: 150,
    prefillMs: 200,
  };
}

const demand: LocalEngineDemand = {
  target: "http://127.0.0.1:19000/v1/completions",
  body: null,
  principal: { bearer: null },
};

const independent: OwnerCutoffWork = { ordering: { kind: "independent" } };
const refuse = (reason: string): Promise<ResidencyApplyProfileResult> =>
  Promise.resolve(
    residencyApplyProfileRefusal({
      node: "owner",
      from: "resident",
      to: "cold",
      reason,
      detail: "test fixture",
    }),
  );

for (const scenario of [
  { name: "unknown", classification: undefined, request: demand },
  { name: "pinned", classification: { ...independent, pinned: true }, request: demand },
  { name: "session-pinned", classification: independent, request: { ...demand, pinned: true } },
  {
    name: "sequence",
    classification: { ordering: { kind: "sequence", key: "same-thread" } } as const,
    request: demand,
  },
  { name: "native cold", classification: independent, request: undefined },
]) {
  test(`${scenario.name} work keeps its admission path and cancels an undispatched cutoff`, async () => {
    const cutoff = new OwnerProfileCutoff({
      classify: (): OwnerCutoffWork | undefined => scenario.classification,
      verifyExclusiveIngress: (): boolean => true,
      maxSwitchWaitMs: 1000,
    });
    let switches = 0;
    const apply = cutoff.apply(
      "owner",
      () => {
        switches++;
        return refuse("FixtureSwitch");
      },
      new AbortController().signal,
    );
    const pending = apply(head());
    expect(cutoff.checkDemand(scenario.request)).toBeUndefined();
    expect(await pending).toMatchObject({ refusal: { reason: "ReservationOrderingBarrier" } });
    expect(switches).toBe(0);
  });
}

test("absolute cutoff uses the earlier switch wait or first response budget", async () => {
  const candidate = head();
  const windows = [
    { maxSwitchWaitMs: 400, expectedOffset: 400 },
    { maxSwitchWaitMs: 800, expectedOffset: 550 },
  ];
  for (const { maxSwitchWaitMs, expectedOffset } of windows) {
    const cutoff = new OwnerProfileCutoff({
      classify: (): OwnerCutoffWork => independent,
      verifyExclusiveIngress: (): boolean => true,
      maxSwitchWaitMs,
    });
    const apply = cutoff.apply(
      "owner",
      (window, cutoffMs) => {
        expect(cutoffMs).toBe(candidate.parkedAtMs + expectedOffset);
        expect(window.deadlineMs).toBe(candidate.firstResponseDeadlineMs - candidate.prefillMs);
        return refuse("FixtureSwitchRefused");
      },
      new AbortController().signal,
    );
    expect(await apply(candidate)).toMatchObject({ refusal: { reason: "FixtureSwitchRefused" } });
    expect(cutoff.checkDemand(demand)).toBeUndefined();
  }
});

test("caller cancellation ends a pending reservation without extending a duplicate", async () => {
  let attempts = 0;
  const cutoff = new OwnerProfileCutoff({
    classify: (): OwnerCutoffWork => independent,
    verifyExclusiveIngress: (): boolean => true,
    maxSwitchWaitMs: 1000,
  });
  const entered = Promise.withResolvers<undefined>();
  const apply = cutoff.apply(
    "owner",
    () => {
      attempts++;
      entered.resolve(undefined);
      return refuse("OwnerNotIdle");
    },
    new AbortController().signal,
  );
  const caller = new AbortController();
  const candidate = head();
  const pending = apply(candidate, caller.signal);
  await entered.promise;
  expect(cutoff.checkDemand(demand)).toMatchObject({ code: "QueueFull" });
  caller.abort();
  const cancelled = await pending;
  expect(cancelled).toMatchObject({ refusal: { reason: "ReservationCancelled" } });
  expect(await apply(candidate)).toEqual(cancelled);
  expect(cutoff.checkDemand(demand)).toBeUndefined();
  expect(attempts).toBe(1);
});

test("a busy owner stops reserving at the unchanged cutoff and allows later demand", async () => {
  const maxSwitchWaitMs = 70;
  const cutoff = new OwnerProfileCutoff({
    classify: (): OwnerCutoffWork => independent,
    verifyExclusiveIngress: (): boolean => true,
    maxSwitchWaitMs,
  });
  const candidate = head();
  const apply = cutoff.apply(
    "owner",
    (_window, cutoffMs) => {
      expect(cutoffMs).toBe(candidate.parkedAtMs + maxSwitchWaitMs);
      return refuse("OwnerNotIdle");
    },
    new AbortController().signal,
  );
  const pending = apply(candidate);
  expect(cutoff.checkDemand(demand)).toMatchObject({ code: "QueueFull" });
  expect(await pending).toMatchObject({ refusal: { reason: "ReservationDeadlineExceeded" } });
  expect(await apply(candidate)).toMatchObject({
    refusal: { reason: "ReservationDeadlineExceeded" },
  });
  const retryAtMs = Date.now();
  expect(
    await apply({ ...candidate, parkedAtMs: retryAtMs, firstResponseDeadlineMs: retryAtMs + 1000 }),
  ).toMatchObject({ refusal: { reason: "ReservationHeadChanged" } });
  expect(cutoff.checkDemand(demand)).toBeUndefined();
});

test("an unverified owner cannot refuse new demand while it rejects the cutoff", async () => {
  const cutoff = new OwnerProfileCutoff({
    classify: (): OwnerCutoffWork => independent,
    verifyExclusiveIngress: (): boolean => false,
    maxSwitchWaitMs: 1000,
  });
  const apply = cutoff.apply("owner", () => refuse("FixtureSwitch"), new AbortController().signal);
  const pending = apply(head());
  expect(cutoff.checkDemand(demand)).toBeUndefined();
  expect(await pending).toMatchObject({ refusal: { reason: "OwnerIngressUnverified" } });
});

test("cancellation clears the demand gate immediately while the switch waits", async () => {
  const cutoff = new OwnerProfileCutoff({
    classify: (): OwnerCutoffWork => independent,
    verifyExclusiveIngress: (): boolean => true,
    maxSwitchWaitMs: 1000,
  });
  const apply = cutoff.apply("owner", () => refuse("OwnerNotIdle"), new AbortController().signal);
  const caller = new AbortController();
  const pending = apply(head(), caller.signal);
  caller.abort();
  expect(cutoff.checkDemand(demand)).toBeUndefined();
  expect(await pending).toMatchObject({ refusal: { reason: "ReservationCancelled" } });
});

test("loss of owner ingress proof immediately stops throttling warm work", async () => {
  let ingress = true;
  const cutoff = new OwnerProfileCutoff({
    classify: (): OwnerCutoffWork => independent,
    verifyExclusiveIngress: (): boolean => ingress,
    maxSwitchWaitMs: 1000,
  });
  const apply = cutoff.apply("owner", () => refuse("OwnerNotIdle"), new AbortController().signal);
  const pending = apply(head());
  expect(cutoff.checkDemand(demand)).toMatchObject({ code: "QueueFull" });
  ingress = false;
  expect(cutoff.checkDemand(demand)).toBeUndefined();
  expect(await pending).toMatchObject({ refusal: { reason: "OwnerIngressUnverified" } });
});

test("classification cannot deny demand once the absolute cutoff expires", async () => {
  const parkedAtMs = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(parkedAtMs);
  const shutdown = new AbortController();
  try {
    const cutoff = new OwnerProfileCutoff({
      classify: (): OwnerCutoffWork => {
        clock.mockReturnValue(parkedAtMs + 100);
        return independent;
      },
      verifyExclusiveIngress: (): boolean => true,
      maxSwitchWaitMs: 100,
    });
    const apply = cutoff.apply("owner", () => refuse("OwnerNotIdle"), shutdown.signal);
    const pending = apply(head(parkedAtMs));
    expect(cutoff.checkDemand(demand)).toBeUndefined();
    expect(await pending).toMatchObject({ refusal: { reason: "ReservationDeadlineExceeded" } });
  } finally {
    shutdown.abort();
    clock.mockRestore();
  }
});
