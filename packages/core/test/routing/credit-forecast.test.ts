import { expect, test } from "bun:test";

import {
  confirmedPool,
  forecastPool,
  IncludedStatusV1,
  type Pool,
} from "../../src/routing/credit-forecast.js";

const day = 86400000;
const now = 100;
const pool = {
  poolId: "pool",
  kind: "openai" as const,
  modelIds: ["fast"],
  generation: 1,
  available: true,
  expiresAt: now + 9 * day + 5000,
  evidenceUntil: now + 60000,
  grantNanos: "100",
  spentNanos: "30",
  heldNanos: "10",
  externalNanos: "5",
  marginNanos: "10",
  usableNanos: "45",
};
const policy = {
  poolId: "pool",
  generation: 1,
  finishGuardMs: 5000,
  observedMs: 7 * day,
  observedPriorityNanos: "28",
  highNanos: "37",
  operationalFloorNanos: "20",
  committedNanos: "2",
  eligibleBacklogNanos: "9",
  serviceLimitNanos: "8",
  expectedDemandNanos: "31",
};

test("exact forecast protects priority demand and caps explicitly eligible backlog", () => {
  expect(forecastPool(pool, now, policy)).toMatchObject({
    dailyTargetNanos: "5",
    protectedNanos: "37",
    projectedUnusedNanos: "14",
    surplusNanos: "6",
    backgroundNanos: "6",
  });
  expect(forecastPool(pool, now, { ...policy, serviceLimitNanos: "3" }).backgroundNanos).toBe("3");
  expect(forecastPool(pool, now, { ...policy, eligibleBacklogNanos: "0" }).backgroundNanos).toBe(
    "0",
  );
  expect(forecastPool(pool, now, { ...policy, observedPriorityNanos: "29" }).protectedNanos).toBe(
    "38",
  );
  expect(forecastPool(pool, now, { ...policy, operationalFloorNanos: "42" }).backgroundNanos).toBe(
    "1",
  );
});

test("unknown history protects the entire pool and stale evidence or cutoff closes planning", () => {
  expect(forecastPool(pool, now)).toMatchObject({ protectedNanos: "45", backgroundNanos: "0" });
  for (const time of [pool.evidenceUntil, pool.expiresAt]) {
    expect(forecastPool(pool, time, policy)).toMatchObject({
      available: false,
      dailyTargetNanos: "0",
      backgroundNanos: "0",
    });
  }
  expect(forecastPool({ ...pool, expiresAt: now + 5000 }, now, policy).available).toBe(false);
  expect(forecastPool({ ...pool, available: false }, now, policy).backgroundNanos).toBe("0");
  expect(forecastPool(pool, now, { ...policy, generation: 2 }).backgroundNanos).toBe("0");
});
test("money is exact beyond Number precision and bounded to positive SQLite range or zero", () => {
  const large = { ...pool, grantNanos: "9223372036854775807", usableNanos: "9223372036854775752" };
  expect(forecastPool(large, now, policy).surplusNanos).toBe("9223372036854775713");
  for (const value of ["1.2", "01", "-1", "9223372036854775808", 1]) {
    expect(
      IncludedStatusV1.safeParse({ schemaVersion: 1, pools: [{ ...pool, spentNanos: value }] })
        .success,
    ).toBe(false);
  }
});

test("background window pins a reviewed cut and preserves every non-background nano", () => {
  const snapshot = { ...pool, statementRevision: 3, heldNanos: "0", evidenceUntil: now + 600000 };
  expect(forecastPool(snapshot, now, policy).backgroundWindow).toEqual({
    poolId: "pool",
    generation: 1,
    statementRevision: 3,
    createdAt: now,
    validUntil: now + 300000,
    floorNanos: "39",
    openingNanos: "45",
  });
  expect(forecastPool(snapshot, now).backgroundWindow).toBeUndefined();
  expect(
    forecastPool({ ...snapshot, heldNanos: "1" }, now, policy).backgroundWindow,
  ).toBeUndefined();
  expect(
    forecastPool({ ...snapshot, evidenceUntil: now + 110000 }, now, policy).backgroundWindow,
  ).toBeUndefined();
});

test("dispatch eligibility matches Sirius on both deadlines and active holds", () => {
  const clear = { ...pool, heldNanos: "0", evidenceUntil: now + 120001, expiresAt: now + 3600001 };
  expect(confirmedPool(clear, now)).toBe(true);
  expect(confirmedPool({ ...clear, evidenceUntil: now + 120000 }, now)).toBe(false);
  expect(confirmedPool({ ...clear, expiresAt: now + 3600000 }, now)).toBe(false);
  expect(confirmedPool({ ...clear, heldNanos: "1" }, now)).toBe(false);
  expect(confirmedPool(clear, now + 1)).toBe(false);
});

test("operator reconciliation gates capacity without treating estimates as paid evidence", () => {
  const current = { ...pool, heldNanos: "0", evidenceUntil: now + day };
  const reconciliation = {
    expectedRemainingNanos: "65",
    reportedPaidNanos: null,
    reconciled: false,
  };
  const read = (report: unknown): Pool =>
    IncludedStatusV1.parse({ schemaVersion: 1, pools: [{ ...current, reconciliation: report }] })
      .pools[0]!;
  const pending = read(reconciliation);
  expect(confirmedPool(pending, now)).toBe(false);
  expect(forecastPool(pending, now, policy).backgroundNanos).toBe("0");
  expect(
    confirmedPool(read({ ...reconciliation, reconciled: true, reportedPaidNanos: "1" }), now),
  ).toBe(false);
  expect(
    confirmedPool(read({ ...reconciliation, reconciled: true, reportedPaidNanos: "0" }), now),
  ).toBe(true);
});

test("only a protected conservative snapshot can route with unknown paid attribution", () => {
  const current = {
    ...pool,
    conservative: true as const,
    grantNanos: "52000000000",
    marginNanos: "5210000000",
    usableNanos: "46789999965",
    statementRevision: 4,
    heldNanos: "0",
    evidenceUntil: now + day,
    reconciliation: {
      expectedRemainingNanos: "51999999965",
      reportedPaidNanos: null,
      reconciled: false,
    },
  };
  expect(confirmedPool(current, now)).toBe(true);
  const { conservative, ...strict } = current;
  expect(conservative).toBe(true);
  expect(confirmedPool(strict, now)).toBe(false);
  expect(confirmedPool({ ...current, marginNanos: "5209999999" }, now)).toBe(false);
  expect(confirmedPool({ ...current, heldNanos: "1", usableNanos: "100" }, now)).toBe(false);
  expect(confirmedPool(current, now + day)).toBe(false);
  expect(forecastPool(current, now, policy).backgroundNanos).toBe("0");
});
