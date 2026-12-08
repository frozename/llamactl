// RED tests for #519: planProfileSwitch must validate ResidencyPolicy config
// at the boundary instead of silently ignoring bad values (fail-open today).
import { expect, test } from "bun:test";

import type { ResidencyGroupDeclaration } from "../src/residency/lifecycle.js";
import type {
  OkPlan,
  PlannerWorkload,
  ProfileSwitchPlan,
  ProfileSwitchPolicy,
  ProfileSwitchRequest,
  RefusalPlan,
} from "../src/residency/planner.js";

import { planProfileSwitch } from "../src/residency/planner.js";

const NOW_MS = 1_000_000_000;

const GROUPS: ResidencyGroupDeclaration[] = [
  { name: "z13-large-gpu", exclusive: true },
  { name: "g", exclusive: true },
];

function workload(id: string, spec: Omit<PlannerWorkload, "id">): PlannerWorkload {
  return {
    id,
    profiles: spec.profiles,
    state: spec.state,
    expectedMemoryGiB: spec.expectedMemoryGiB,
    ...(spec.group === undefined ? {} : { group: spec.group }),
    ...(spec.protected === undefined ? {} : { protected: spec.protected }),
    ...(spec.disabled === undefined ? {} : { disabled: spec.disabled }),
    ...(spec.loadedAtMs === undefined ? {} : { loadedAtMs: spec.loadedAtMs }),
  };
}

function p2Workloads(): PlannerWorkload[] {
  return [
    workload("chat", { profiles: ["interactive"], state: "ready", expectedMemoryGiB: 20 }),
    workload("coder", { profiles: ["interactive"], state: "ready", expectedMemoryGiB: 8 }),
    workload("embed", { profiles: [], state: "ready", expectedMemoryGiB: 2, protected: true }),
    workload("dream", {
      profiles: ["maintenance"],
      state: "downloaded",
      expectedMemoryGiB: 24,
    }),
  ];
}

function mapWorkload(
  workloads: PlannerWorkload[],
  id: string,
  update: (wl: PlannerWorkload) => PlannerWorkload,
): PlannerWorkload[] {
  return workloads.map((wl) => (wl.id === id ? update(wl) : wl));
}

function withLoadedAgo(ids: string[], ageMs: number): PlannerWorkload[] {
  let workloads = p2Workloads();
  for (const id of ids) {
    workloads = mapWorkload(workloads, id, (wl) => ({ ...wl, loadedAtMs: NOW_MS - ageMs }));
  }
  return workloads;
}

type RequestSpec = {
  node?: string;
  to?: string;
  from?: string | null;
  budgetGiB?: number | null;
  groups?: ResidencyGroupDeclaration[];
  workloads?: PlannerWorkload[];
  requiredServices?: string[];
  policy?: ProfileSwitchPolicy;
  lastSwitchAtMs?: number | null;
  inFlightOperationId?: string | null;
  nowMs?: number;
  timeouts?: ProfileSwitchRequest["timeouts"];
};

function req(over: RequestSpec = {}): ProfileSwitchRequest {
  return {
    node: over.node ?? "node-a",
    to: over.to ?? "maintenance",
    ...(over.from === undefined ? {} : { from: over.from }),
    budgetGiB: over.budgetGiB === undefined ? 48 : over.budgetGiB,
    groups: over.groups ?? GROUPS,
    workloads: over.workloads ?? p2Workloads(),
    ...(over.requiredServices === undefined ? {} : { requiredServices: over.requiredServices }),
    ...(over.policy === undefined ? {} : { policy: over.policy }),
    ...(over.lastSwitchAtMs === undefined ? {} : { lastSwitchAtMs: over.lastSwitchAtMs }),
    ...(over.inFlightOperationId === undefined
      ? {}
      : { inFlightOperationId: over.inFlightOperationId }),
    nowMs: over.nowMs ?? NOW_MS,
    ...(over.timeouts === undefined ? {} : { timeouts: over.timeouts }),
  };
}

function expectOk(plan: ProfileSwitchPlan): asserts plan is OkPlan {
  expect(plan.ok).toBe(true);
}

function expectRefused(plan: ProfileSwitchPlan): asserts plan is RefusalPlan {
  expect(plan.ok).toBe(false);
}

const BAD_POLICY_VALUES: unknown[] = [
  Number.NaN,
  -1,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  null,
  "300",
  true,
];

test("#519 R1a: invalid minResidencySeconds refuses as InvalidRequest with a field-level detail", () => {
  for (const value of BAD_POLICY_VALUES) {
    const plan = planProfileSwitch(
      req({
        from: "interactive",
        policy: { minResidencySeconds: value } as unknown as ProfileSwitchPolicy,
      }),
    );
    expectRefused(plan);
    expect(plan.reason).toBe("InvalidRequest");
    expect(plan.detail).toBe("policy.minResidencySeconds must be a finite non-negative number");
    expect(plan.steps).toEqual([]);
    expect(plan.retryAfterMs).toBeNull();
  }
});

test("#519 R1b: invalid switchCooldownSeconds refuses as InvalidRequest with a field-level detail", () => {
  for (const value of BAD_POLICY_VALUES) {
    const plan = planProfileSwitch(
      req({
        from: "interactive",
        policy: { switchCooldownSeconds: value } as unknown as ProfileSwitchPolicy,
      }),
    );
    expectRefused(plan);
    expect(plan.reason).toBe("InvalidRequest");
    expect(plan.detail).toBe("policy.switchCooldownSeconds must be a finite non-negative number");
    expect(plan.steps).toEqual([]);
    expect(plan.retryAfterMs).toBeNull();
  }
});

test("#519 R2: non-object policies refuse as InvalidRequest with the policy-object detail", () => {
  const badPolicies: unknown[] = ["abc", 5, [1], true];
  for (const policy of badPolicies) {
    const plan = planProfileSwitch(
      req({ from: "interactive", policy: policy as ProfileSwitchPolicy }),
    );
    expectRefused(plan);
    expect(plan.reason).toBe("InvalidRequest");
    expect(plan.detail).toBe("policy must be an object");
    expect(plan.steps).toEqual([]);
    expect(plan.retryAfterMs).toBeNull();
  }
});

test("#519 R3: an infinite minResidencySeconds refuses instead of silently evicting fresh victims", () => {
  // The fail-open scenario: at base resolveResidencyPolicy drops the Infinity,
  // the gate disappears and 1s-old chat/coder are planned for eviction.
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { minResidencySeconds: Number.POSITIVE_INFINITY } as unknown as ProfileSwitchPolicy,
      workloads: withLoadedAgo(["chat", "coder"], 1_000),
    }),
  );
  expectRefused(plan);
  expect(plan.ok).toBe(false);
  expect(plan.reason).toBe("InvalidRequest");
  expect(plan.reason).not.toBe("MinResidency");
  expect(plan.steps).toEqual([]);
});

test("#519 R4: a NaN switchCooldownSeconds with a recent switch refuses as InvalidRequest", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { switchCooldownSeconds: Number.NaN } as unknown as ProfileSwitchPolicy,
      lastSwitchAtMs: NOW_MS - 100_000,
    }),
  );
  expectRefused(plan);
  expect(plan.reason).toBe("InvalidRequest");
  expect(plan.steps).toEqual([]);
  expect(plan.retryAfterMs).toBeNull();
});

test("#519 R5: policy validation runs before the noop short-circuit", () => {
  // interactive -> interactive is a noop; an invalid policy must still refuse.
  const plan = planProfileSwitch(
    req({
      to: "interactive",
      from: "interactive",
      policy: { switchCooldownSeconds: -1 } as unknown as ProfileSwitchPolicy,
    }),
  );
  expectRefused(plan);
  expect(plan.reason).toBe("InvalidRequest");
  expect(plan.steps).toEqual([]);
  expect(plan.retryAfterMs).toBeNull();
});

test("#519 G1: absent, null and empty policies all plan ok identically to no policy", () => {
  const base = planProfileSwitch(req({ from: "interactive" }));
  expectOk(base);
  expect(base.deadlineMs).toBe(NOW_MS + 810_000);
  expect(base.victims).toEqual(["chat", "coder"]);

  const nullPlan = planProfileSwitch(
    req({ from: "interactive", policy: null as unknown as ProfileSwitchPolicy }),
  );
  expectOk(nullPlan);
  expect(nullPlan).toEqual(base);

  const emptyPlan = planProfileSwitch(req({ from: "interactive", policy: {} }));
  expectOk(emptyPlan);
  expect(emptyPlan).toEqual(base);
});

test("#519 G2: zero gates are valid and still plan ok", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { minResidencySeconds: 0, switchCooldownSeconds: 0 },
    }),
  );
  expectOk(plan);
  expect(plan.noop).toBe(false);
  expect(plan.victims).toEqual(["chat", "coder"]);
});

test("#519 G3: a present key with an undefined value counts as absent", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { switchCooldownSeconds: undefined } as unknown as ProfileSwitchPolicy,
    }),
  );
  expectOk(plan);
  expect(plan.victims).toEqual(["chat", "coder"]);
});

test("#519 G4: unrelated policy keys are ignored", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { idleEvictSeconds: -5, safetyMarginRatio: 7 } as unknown as ProfileSwitchPolicy,
    }),
  );
  expectOk(plan);
  expect(plan.victims).toEqual(["chat", "coder"]);
});

test("#519 G5a: a valid cooldown still refuses with the remaining retryAfterMs", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { switchCooldownSeconds: 300 },
      lastSwitchAtMs: NOW_MS - 100_000,
    }),
  );
  expectRefused(plan);
  expect(plan.reason).toBe("Cooldown");
  expect(plan.retryAfterMs).toBe(200_000);
  expect(plan.steps).toEqual([]);
});

test("#519 G5b: a valid minResidency still refuses too-young victims with the remaining retryAfterMs", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { minResidencySeconds: 600 },
      workloads: withLoadedAgo(["chat", "coder"], 100_000),
    }),
  );
  expectRefused(plan);
  expect(plan.reason).toBe("MinResidency");
  expect(plan.workloads).toEqual(["chat", "coder"]);
  expect(plan.retryAfterMs).toBe(500_000);
  expect(plan.steps).toEqual([]);
});

test("#519 G6: a fractional cooldown is valid so the check is not an integer check", () => {
  const plan = planProfileSwitch(
    req({ from: "interactive", policy: { switchCooldownSeconds: 1.5 } }),
  );
  expectOk(plan);
  expect(plan.noop).toBe(false);
});

test("#519 G7: timeout validation still precedes policy validation", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      timeouts: { drainMs: -1 },
      policy: { switchCooldownSeconds: Number.NaN } as unknown as ProfileSwitchPolicy,
    }),
  );
  expectRefused(plan);
  expect(plan.reason).toBe("InvalidRequest");
  expect(plan.detail).toBe("timeouts.drainMs must be a finite non-negative number");
  expect(plan.steps).toEqual([]);
});
