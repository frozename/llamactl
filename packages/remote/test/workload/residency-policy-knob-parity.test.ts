// #519: the residency knob names are enumerated in four places that can drift
// apart — the NodeRun manifest boundary (`ResidencyPolicySchema`), the core
// defaults and resolver (`DEFAULT_RESIDENCY_POLICY` /
// `resolveResidencyPolicy`), the residencyStatus read-out
// (`RESIDENCY_POLICY_KNOBS` / `effectiveResidencyPolicy`) and the ranking input
// copy (`toPartialResidencyPolicy`). This pins every list to one canonical set,
// pins each knob's schema domain against the resolver's domain, and pins the
// defaults, so a new or retuned shared knob has to move all four lists at
// once. The managed owner's platform swap allowances belong to the schema
// and managed admission, outside the shared core policy.
//
// `Knob` is derived from the core `ResidencyPolicy` interface, so a knob added
// there breaks the pinned `Record<Knob, number>` tables at typecheck time
// rather than silently reporting a stale list.
import {
  DEFAULT_RESIDENCY_POLICY,
  MEMORY_BUDGET_HEADROOM_RATIO,
  type ResidencyPolicy,
  resolveResidencyPolicy,
} from "@llamactl/core/residency/admission";
import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

import { createResidencyRankingSource } from "../../src/proxy/residency-ranking.js";
import {
  effectiveResidencyPolicy,
  RESIDENCY_POLICY_KNOBS,
} from "../../src/residency/procedures.js";
import { existsSync, readFileSync } from "../../src/safe-fs.js";
import {
  type NodeRun,
  type NodeRunResidency,
  NodeRunSchema,
  ResidencyPolicySchema,
} from "../../src/workload/noderun-schema.js";

type Knob = keyof ResidencyPolicy;

const KNOBS = [
  "idleEvictSeconds",
  "minResidencySeconds",
  "switchCooldownSeconds",
  "safetyMarginRatio",
  "residentPreference",
  "coldLoadPenaltyMs",
] as const satisfies readonly Knob[];

const DEFAULTS: Record<Knob, number> = {
  idleEvictSeconds: 0,
  minResidencySeconds: 0,
  switchCooldownSeconds: 0,
  safetyMarginRatio: 0.75,
  residentPreference: 0,
  coldLoadPenaltyMs: 0,
};

// One in-domain, non-default value per knob: enough to tell "the knob was
// carried" from "the knob fell through to its default".
const OVERRIDES: Record<Knob, number> = {
  idleEvictSeconds: 300,
  minResidencySeconds: 60,
  switchCooldownSeconds: 45,
  safetyMarginRatio: 0.5,
  residentPreference: 2,
  coldLoadPenaltyMs: 1500,
};

// Shared candidate vector for the schema/resolver domain comparison: negatives,
// fractions, the margin boundaries, a large value and the non-finite values.
const CANDIDATES: readonly number[] = [
  -1,
  -0.5,
  0,
  0.25,
  0.5,
  0.75,
  1,
  1.5,
  2,
  300,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
];

// What the manifest boundary accepts per knob: the three integer windows take
// non-negative integers, the margin takes (0, 1], the ranking preference is any
// non-negative number. A widened or narrowed domain here is a contract change.
const ACCEPTED: Record<Knob, readonly number[]> = {
  idleEvictSeconds: [0, 1, 2, 300],
  minResidencySeconds: [0, 1, 2, 300],
  switchCooldownSeconds: [0, 1, 2, 300],
  safetyMarginRatio: [0.25, 0.5, 0.75, 1],
  residentPreference: [0, 0.25, 0.5, 0.75, 1, 1.5, 2, 300],
  coldLoadPenaltyMs: [0, 1, 2, 300],
};

const REPO = resolve(import.meta.dir, "../../../..");
const REMOTE_INDEX = join(REPO, "packages/remote/src/index.ts");

function readOrEmpty(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

const RANKING_NODE = "mac-mini";

function rankingNodeRun(residency: NodeRunResidency): NodeRun {
  return NodeRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name: RANKING_NODE },
    spec: { node: RANKING_NODE, residency },
  });
}

// The policy the ranker actually receives: the cached ranking source's
// policy() for a NodeRun carrying `residency`, read through the real copy.
function rankingPolicy(residency: NodeRunResidency): Partial<ResidencyPolicy> | null {
  const source = createResidencyRankingSource({
    env: { LLAMACTL_NODE_NAME: RANKING_NODE },
    nodeId: "local",
    listNodeRuns: () => [rankingNodeRun(residency)],
    readStore: () => ({ path: "/nonexistent/residency.json", present: false }),
    now: () => 1_000_000,
  });
  return source.policy();
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

function schemaAccepts(knob: Knob, value: number): boolean {
  return ResidencyPolicySchema.safeParse({ [knob]: value }).success;
}

function resolverHonors(knob: Knob, value: number): boolean {
  return resolveResidencyPolicy({ [knob]: value })[knob] === value;
}

function overridePolicy(): Partial<ResidencyPolicy> {
  const overrides: Partial<ResidencyPolicy> = {};
  for (const knob of KNOBS) overrides[knob] = OVERRIDES[knob];
  return overrides;
}

describe("#519 residency knob lists", () => {
  test("RESIDENCY_POLICY_KNOBS is the canonical list, in order, without duplicates", () => {
    expect(RESIDENCY_POLICY_KNOBS).toEqual([...KNOBS]);
    expect(new Set(RESIDENCY_POLICY_KNOBS).size).toBe(KNOBS.length);
  });

  test("the NodeRun schema accepts the shared knobs and the managed admission allowances", () => {
    const allowances = { maxQuietSwapMiB: 192, maxQuietDarwinSwapMiB: 3_072 };
    expect(sorted(Object.keys(ResidencyPolicySchema.shape))).toEqual(
      sorted([...KNOBS, ...Object.keys(allowances), "darwinAvailability"]),
    );
    const parsed = ResidencyPolicySchema.parse(allowances);
    expect(parsed).toEqual(allowances);
    expect(rankingPolicy(parsed)).toEqual({});
    expect(effectiveResidencyPolicy(parsed)).toEqual(effectiveResidencyPolicy(undefined));
    expect(ResidencyPolicySchema.safeParse({ bogusKnob: 1 }).success).toBe(false);
  });

  test("the NodeRun schema accepts exactly the free and reclaimable Darwin availability modes", () => {
    expect(ResidencyPolicySchema.parse({ darwinAvailability: "free" })).toEqual({
      darwinAvailability: "free",
    });
    expect(ResidencyPolicySchema.parse({ darwinAvailability: "reclaimable" })).toEqual({
      darwinAvailability: "reclaimable",
    });
    for (const value of ["", "speculative", "RECLAIMABLE", 1, null, true]) {
      expect(ResidencyPolicySchema.safeParse({ darwinAvailability: value }).success).toBe(false);
    }
  });

  test("DEFAULT_RESIDENCY_POLICY covers the canonical knobs with the pinned defaults", () => {
    expect(sorted(Object.keys(DEFAULT_RESIDENCY_POLICY))).toEqual(sorted(KNOBS));
    expect({ ...DEFAULT_RESIDENCY_POLICY }).toEqual({ ...DEFAULTS });
    expect(DEFAULT_RESIDENCY_POLICY.safetyMarginRatio).toBe(MEMORY_BUDGET_HEADROOM_RATIO);
    expect(Object.isFrozen(DEFAULT_RESIDENCY_POLICY)).toBe(true);
  });

  test("the ranking input carries every knob value except the parse-only idle window", () => {
    // idleEvictSeconds stays out of the ranking path on purpose: it is
    // operator-invoked only, so the ranker must never see it.
    for (const knob of KNOBS) {
      const policy = rankingPolicy(ResidencyPolicySchema.parse({ [knob]: OVERRIDES[knob] }));
      expect(policy).toEqual(knob === "idleEvictSeconds" ? {} : { [knob]: OVERRIDES[knob] });
    }
    const full = rankingPolicy(ResidencyPolicySchema.parse({ ...OVERRIDES }));
    const { idleEvictSeconds: _idle, ...ranked } = OVERRIDES;
    expect(full).toEqual(ranked);
  });

  test("the package entry re-exports the canonical list", () => {
    expect(readOrEmpty(REMOTE_INDEX)).toContain("RESIDENCY_POLICY_KNOBS");
  });
});

describe("#519 schema and resolver parity", () => {
  test("the resolver returns exactly the canonical knobs for every input shape", () => {
    for (const input of [undefined, null, {}, overridePolicy()]) {
      expect(sorted(Object.keys(resolveResidencyPolicy(input)))).toEqual(sorted(KNOBS));
    }
    expect(resolveResidencyPolicy()).toEqual({ ...DEFAULTS });
    expect(resolveResidencyPolicy(null)).toEqual({ ...DEFAULTS });
  });

  test("every knob override flows through the resolver", () => {
    for (const knob of KNOBS) {
      expect(resolveResidencyPolicy({ [knob]: OVERRIDES[knob] })[knob]).toBe(OVERRIDES[knob]);
    }
    expect(resolveResidencyPolicy(overridePolicy())).toEqual({ ...OVERRIDES });
  });

  test("the schema accepts exactly the pinned candidate values per knob", () => {
    for (const knob of KNOBS) {
      expect(CANDIDATES.filter((value) => schemaAccepts(knob, value))).toEqual([...ACCEPTED[knob]]);
    }
  });

  test("the resolver honors every value the manifest boundary accepts", () => {
    // The manifest is the only writer of these overrides: a value it accepts
    // must never be dropped back to the default by the resolver, or the
    // operator's setting is silently ignored.
    for (const knob of KNOBS) {
      for (const value of ACCEPTED[knob]) {
        expect(schemaAccepts(knob, value)).toBe(true);
        expect(resolverHonors(knob, value)).toBe(true);
      }
    }
  });

  test("the resolver's drop set stays inside the schema's reject set", () => {
    for (const knob of KNOBS) {
      for (const value of CANDIDATES) {
        if (resolverHonors(knob, value)) continue;
        expect(schemaAccepts(knob, value)).toBe(false);
        expect(resolveResidencyPolicy({ [knob]: value })[knob]).toBe(DEFAULTS[knob]);
      }
    }
    // Explicit guards for the values the resolver clamps rather than rejects.
    expect(resolveResidencyPolicy({ safetyMarginRatio: 0 }).safetyMarginRatio).toBe(0.75);
    expect(resolveResidencyPolicy({ safetyMarginRatio: 1.25 }).safetyMarginRatio).toBe(0.75);
  });
});

describe("#519 effective policy read-out", () => {
  test("an unset policy reports the defaults for every knob, in the canonical order", () => {
    for (const input of [undefined, null, {}]) {
      const reported = effectiveResidencyPolicy(input);
      expect(reported.knobs.map((entry) => entry.name)).toEqual([...KNOBS]);
      for (const entry of reported.knobs) {
        expect(entry.value).toBe(DEFAULTS[entry.name]);
        expect(entry.defaulted).toBe(true);
      }
    }
  });

  test("each knob flows from the parsed manifest through the read-out", () => {
    for (const knob of KNOBS) {
      const residency = ResidencyPolicySchema.parse({ [knob]: OVERRIDES[knob] });
      const reported = effectiveResidencyPolicy(residency);
      expect(reported.knobs.map((entry) => entry.name)).toEqual([...KNOBS]);
      for (const entry of reported.knobs) {
        const expected = entry.name === knob ? OVERRIDES[entry.name] : DEFAULTS[entry.name];
        expect(entry.value).toBe(expected);
        expect(entry.defaulted).toBe(entry.name !== knob);
      }
    }
  });

  test("a full NodeRun manifest reports every knob as set", () => {
    const parsed = NodeRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "NodeRun",
      metadata: { name: "mac-mini" },
      spec: { node: "mac-mini", residency: { ...OVERRIDES } },
    });
    const reported = effectiveResidencyPolicy(parsed.spec.residency);
    expect(reported.knobs.map((entry) => entry.name)).toEqual([...KNOBS]);
    for (const entry of reported.knobs) {
      expect(entry.value).toBe(OVERRIDES[entry.name]);
      expect(entry.defaulted).toBe(false);
    }
  });

  test("a resolver-rejected raw value reports the default as defaulted", () => {
    // The margin bounds the resolver clamps away (0 and above 1): the read-out
    // must report the effective default, not echo the raw value as set.
    for (const raw of [0, 1.25]) {
      const reported = effectiveResidencyPolicy({ safetyMarginRatio: raw });
      const entry = reported.knobs.find((knob) => knob.name === "safetyMarginRatio");
      expect(entry).toBeDefined();
      expect(entry?.value).toBe(DEFAULTS.safetyMarginRatio);
      expect(entry?.defaulted).toBe(true);
    }
  });

  test("the read-out agrees with the resolver knob for knob", () => {
    const policies: (Partial<ResidencyPolicy> | null | undefined)[] = [
      undefined,
      null,
      {},
      { minResidencySeconds: 90 },
      { residentPreference: 3, coldLoadPenaltyMs: 250 },
      { safetyMarginRatio: 1, switchCooldownSeconds: 0 },
      overridePolicy(),
    ];
    for (const policy of policies) {
      const resolved = resolveResidencyPolicy(policy);
      for (const entry of effectiveResidencyPolicy(policy).knobs) {
        expect(entry.value).toBe(resolved[entry.name]);
      }
    }
  });
});
