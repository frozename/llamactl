import { expect, test } from "bun:test";

import type { ResidencyGroupDeclaration } from "../src/residency/lifecycle.js";
import type {
  OkPlan,
  PlannerWorkload,
  ProfileSwitchPlan,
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

type RequestOverrides = {
  from?: string | null;
  workloads?: PlannerWorkload[];
  policy?: ProfileSwitchRequest["policy"];
  lastSwitchAtMs?: number | null;
};

function req(over: RequestOverrides = {}): ProfileSwitchRequest {
  return {
    node: "node-a",
    to: "maintenance",
    budgetGiB: 48,
    groups: GROUPS,
    workloads: over.workloads ?? p2Workloads(),
    nowMs: NOW_MS,
    ...(over.from === undefined ? {} : { from: over.from }),
    ...(over.policy === undefined ? {} : { policy: over.policy }),
    ...(over.lastSwitchAtMs === undefined ? {} : { lastSwitchAtMs: over.lastSwitchAtMs }),
  };
}

function withLoadedAt(id: string, ms: number): PlannerWorkload[] {
  return p2Workloads().map((wl) => (wl.id === id ? { ...wl, loadedAtMs: ms } : wl));
}

function expectOk(plan: ProfileSwitchPlan): asserts plan is OkPlan {
  expect(plan.ok).toBe(true);
}

function expectRefusal(plan: ProfileSwitchPlan): asserts plan is RefusalPlan {
  expect(plan.ok).toBe(false);
}

test("#519 PC1: a future-dated cooldown record clamps to now", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { switchCooldownSeconds: 300 },
      lastSwitchAtMs: NOW_MS + 30_000,
    }),
  );

  expectRefusal(plan);
  expect(plan.reason).toBe("Cooldown");
  expect(plan.retryAfterMs).toBe(300_000);
  expect(plan.detail).toContain("300000ms remaining");
  expect(plan.steps).toEqual([]);
});

test("#519 PC2: a positive-infinite cooldown record does not refuse the switch", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { switchCooldownSeconds: 300 },
      lastSwitchAtMs: Number.POSITIVE_INFINITY,
    }),
  );

  expectOk(plan);
  expect(plan.noop).toBe(false);
});

test("#519 PC3: a future-dated ready instant clamps to now", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { minResidencySeconds: 600 },
      workloads: withLoadedAt("chat", NOW_MS + 45_000),
    }),
  );

  expectRefusal(plan);
  expect(plan.reason).toBe("MinResidency");
  expect(plan.workloads).toEqual(["chat"]);
  expect(plan.retryAfterMs).toBe(600_000);
  expect(plan.steps).toEqual([]);
});

test("#519 PC4: a positive-infinite ready instant does not block its victim", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { minResidencySeconds: 600 },
      workloads: withLoadedAt("chat", Number.POSITIVE_INFINITY),
    }),
  );

  expectOk(plan);
  expect(plan.victims).toContain("chat");
  expect(plan.victims).toContain("coder");
});

test("#519 PC5: mixed victim instants use the clamped maximum retryAfterMs", () => {
  const workloads = withLoadedAt("chat", NOW_MS + 45_000).map((wl) =>
    wl.id === "coder" ? { ...wl, loadedAtMs: NOW_MS - 60_000 } : wl,
  );
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { minResidencySeconds: 600 },
      workloads,
    }),
  );

  expectRefusal(plan);
  expect(plan.reason).toBe("MinResidency");
  expect(plan.workloads).toEqual(["chat", "coder"]);
  expect(plan.retryAfterMs).toBe(600_000);
  expect(plan.steps).toEqual([]);
});

test("#519 PG1: a NaN cooldown record remains allowed", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { switchCooldownSeconds: 300 },
      lastSwitchAtMs: Number.NaN,
    }),
  );

  expectOk(plan);
  expect(plan.noop).toBe(false);
});

test("#519 PG2: a negative-infinite cooldown record remains allowed", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { switchCooldownSeconds: 300 },
      lastSwitchAtMs: Number.NEGATIVE_INFINITY,
    }),
  );

  expectOk(plan);
  expect(plan.noop).toBe(false);
});

test("#519 PG3: a cooldown record exactly at now still refuses for the full window", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { switchCooldownSeconds: 300 },
      lastSwitchAtMs: NOW_MS,
    }),
  );

  expectRefusal(plan);
  expect(plan.reason).toBe("Cooldown");
  expect(plan.retryAfterMs).toBe(300_000);
  expect(plan.steps).toEqual([]);
});

test("#519 PG4: a NaN ready instant remains allowed", () => {
  const plan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { minResidencySeconds: 600 },
      workloads: withLoadedAt("chat", Number.NaN),
    }),
  );

  expectOk(plan);
  expect(plan.victims).toContain("chat");
  expect(plan.victims).toContain("coder");
});

test("#519 PG5: past instants keep their absolute retryAfterMs values", () => {
  const cooldownPlan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { switchCooldownSeconds: 300 },
      lastSwitchAtMs: NOW_MS - 100_000,
    }),
  );
  expectRefusal(cooldownPlan);
  expect(cooldownPlan.reason).toBe("Cooldown");
  expect(cooldownPlan.retryAfterMs).toBe(200_000);

  const residencyPlan = planProfileSwitch(
    req({
      from: "interactive",
      policy: { minResidencySeconds: 600 },
      workloads: withLoadedAt("chat", NOW_MS - 60_000),
    }),
  );
  expectRefusal(residencyPlan);
  expect(residencyPlan.reason).toBe("MinResidency");
  expect(residencyPlan.retryAfterMs).toBe(540_000);
});

test("#519 PG6: a non-finite or missing ready instant does not stop later victims being checked", () => {
  const cases: { label: string; chatLoadedAtMs: number | undefined }[] = [
    { label: "NaN", chatLoadedAtMs: Number.NaN },
    { label: "Infinity", chatLoadedAtMs: Number.POSITIVE_INFINITY },
    { label: "undefined", chatLoadedAtMs: undefined },
  ];

  for (const { label, chatLoadedAtMs } of cases) {
    const workloads = p2Workloads().map((wl) => {
      if (wl.id === "chat") {
        const { loadedAtMs: _omit, ...rest } = wl;
        return chatLoadedAtMs === undefined ? rest : { ...rest, loadedAtMs: chatLoadedAtMs };
      }
      if (wl.id === "coder") return { ...wl, loadedAtMs: NOW_MS - 60_000 };
      return wl;
    });
    expect(workloads.map((wl) => wl.id).indexOf("chat")).toBeLessThan(
      workloads.map((wl) => wl.id).indexOf("coder"),
    );

    const plan = planProfileSwitch(
      req({
        from: "interactive",
        policy: { minResidencySeconds: 600 },
        workloads,
      }),
    );

    expectRefusal(plan);
    expect({ label, reason: plan.reason }).toEqual({ label, reason: "MinResidency" });
    expect({ label, workloads: plan.workloads }).toEqual({ label, workloads: ["coder"] });
    expect({ label, retryAfterMs: plan.retryAfterMs }).toEqual({ label, retryAfterMs: 540_000 });
    expect(plan.steps).toEqual([]);
  }
});
