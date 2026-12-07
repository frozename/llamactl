/**
 * RED contract tests for the target-owned admission authority lifecycle
 * (plan v3 — "Ordered RED/GREEN work packages", "Authority lifecycle"
 * item). One case per contract rule; all observation is injected, no
 * real processes are spawned or signaled.
 *
 * The pure generation-evidence judge (`judgeGeneration`, verdicts
 * same-generation / verified-absent / different-generation / uncertain)
 * is imported from packages/core/src/residency/generation-evidence.ts.
 *
 * Contract notes pinned here:
 * - admit() maps the store's join-pending/already-resident onto
 *   "joined"/"resident"; refused outcomes carry the policy reason
 *   verbatim. The budget comes from the injected budgetGiB() probe on
 *   every call; undefined refuses BudgetUnknown, never unlimited.
 * - recordGeneration() validates the fence token without consuming it —
 *   the same token then drives completeReady()/failUncertain().
 * - tryRelease() is the only release path and frees a charge only on
 *   verified whole-runtime absence: every recorded generation judges
 *   verified-absent under a fresh observation, and the runtime-dir pid
 *   record is present and names a recorded generation. A vanished pid
 *   record, an unidentifiable death, a conflicting pid record, a claim
 *   with no captured generation, or a live-looking observation all
 *   retain the charge. Uncertain is absorbing — nothing repromotes it.
 * - An unreadable store still opens: the authority is degraded and every
 *   admit refuses AuthorityUnavailable — degraded, never legacy.
 * - Ownership (plan v3 "Atomic claim and lifecycle contract"): open stakes
 *   opts.owner on a vacant ledger; with a recorded previous owner it is
 *   observed through opts.observe and judged by the generation identity
 *   rule. Verified-absent recovers (epoch rotates, orphan pendings sweep);
 *   the same process continues as owner with no rotation; a live or
 *   unidentifiable other owner degrades the authority — never a steal.
 * - Generations are persisted in the store keyed by claim_id (#384): a
 *   close + reopen under the same owner shows the same generations in
 *   snapshot(), a claim whose generations survived the restart can be
 *   released on verified absence plus a matching pid record, and a
 *   release deletes the claim's generation rows.
 * - A ledger degraded after open stays a managed surface (#383): the
 *   store's typed snapshot failure translates into the documented empty
 *   snapshot and admits keep refusing AuthorityUnavailable.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type AdmissionAuthority,
  type AdmitRequest,
  type AuthorityClaimRow,
  type DetachedGroupState,
  type GenerationRecord,
  openAdmissionAuthority,
  type ProcessObservation,
} from "../../src/residency/admission-authority.js";
import {
  type AdmissionStore,
  AuthorityUnavailableError,
  type ClaimRow,
  openAdmissionStore,
  type OwnerIdentity,
} from "../../src/residency/admission-store.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

interface Harness {
  authority: AdmissionAuthority;
  observations: Map<number, ProcessObservation>;
  pidFiles: Map<string, number>;
  budget: { value: number | undefined };
  dir: string;
  storePath: string;
  owner: OwnerIdentity;
  cleanup: () => void;
}

let nextFakeOwnerPid = 9001;

// openAdmissionAuthority must not throw for a healthy store; asserting
// here keeps a not-implemented or broken open as an assertion failure,
// not a crash. `opts.dir` reopens an existing harness's directory;
// `opts.observations` is pre-seeded so the open-time owner check sees it.
const openAuthority = (
  budgetGiB: number | undefined = 24,
  opts?: {
    dir?: string | undefined;
    owner?: OwnerIdentity | undefined;
    observations?: Map<number, ProcessObservation> | undefined;
    observe?: (pid: number) => ProcessObservation | undefined;
    observeGroup?: (generation: GenerationRecord) => DetachedGroupState;
    pidFiles?: Map<string, number> | undefined;
  },
): Harness => {
  const createdDir = opts?.dir === undefined;
  const dir = opts?.dir ?? mkdtempSync(join(tmpdir(), "llamactl-admission-authority-"));
  const observations = opts?.observations ?? new Map<number, ProcessObservation>();
  const pidFiles = opts?.pidFiles ?? new Map<string, number>();
  const budget = { value: budgetGiB };
  const owner = opts?.owner ?? { pid: nextFakeOwnerPid++ };
  const storePath = join(dir, "admission.db");
  let authority: AdmissionAuthority | undefined;
  let threw: unknown;
  try {
    authority = openAdmissionAuthority({
      storePath,
      budgetGiB: () => budget.value,
      observe: opts?.observe ?? ((pid): ProcessObservation | undefined => observations.get(pid)),
      ...(opts?.observeGroup === undefined ? {} : { observeGroup: opts.observeGroup }),
      readPidFile: (key) => pidFiles.get(key),
      owner,
    });
  } catch (e) {
    threw = e;
  }
  if (threw !== undefined || authority === undefined) {
    if (createdDir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  expect(threw).toBeUndefined();
  if (authority === undefined) {
    throw new Error("openAdmissionAuthority returned no authority");
  }
  return {
    authority,
    observations,
    pidFiles,
    budget,
    dir,
    storePath,
    owner,
    cleanup: (): void => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

// Plain store peeks observe the ledger through a second, non-owning
// connection; each is wrapped so a not-implemented read is an assertion
// failure, not a crash.
test("recorded generation judgment distinguishes live, reused, absent and unobservable processes", () => {
  const harness = openAuthority();
  try {
    const recorded = {
      pid: 4242,
      birthId: "linux:boot:100",
      processGroupId: 4242,
      processGroupScope: "linux:boot:pid:[1]",
    };
    expect(harness.authority.judgeRecordedGeneration(recorded)).toBe("unknown");
    harness.observations.set(4242, { ...recorded, alive: true });
    expect(harness.authority.judgeRecordedGeneration(recorded)).toBe("alive");
    harness.observations.set(4242, {
      ...recorded,
      birthId: "linux:boot:200",
      alive: true,
    });
    expect(harness.authority.judgeRecordedGeneration(recorded)).toBe("dead");
    harness.observations.set(4242, { ...recorded, alive: false });
    expect(harness.authority.judgeRecordedGeneration(recorded)).toBe("dead");
  } finally {
    harness.cleanup();
  }
});

const peekStore = (storePath: string): AdmissionStore => {
  let store: AdmissionStore | undefined;
  let threw: unknown;
  try {
    store = openAdmissionStore({ path: storePath });
  } catch (e) {
    threw = e;
  }
  expect(threw).toBeUndefined();
  if (store === undefined) {
    throw new Error("openAdmissionStore returned no store");
  }
  return store;
};

const peekEpoch = (storePath: string): number => {
  const store = peekStore(storePath);
  try {
    return store.epoch();
  } finally {
    store.close();
  }
};

const peekOwner = (storePath: string): OwnerIdentity | undefined => {
  const store = peekStore(storePath);
  let owner: OwnerIdentity | undefined;
  let threw: unknown;
  try {
    owner = store.recordedOwner();
  } catch (e) {
    threw = e;
  } finally {
    store.close();
  }
  expect(threw).toBeUndefined();
  return owner;
};

// Same not-implemented-to-assertion wrapping as peekOwner.
const peekGenerations = (storePath: string, claimId: string): readonly GenerationRecord[] => {
  const store = peekStore(storePath);
  let generations: readonly GenerationRecord[] | undefined;
  let threw: unknown;
  try {
    generations = store.generationsOf(claimId);
  } catch (e) {
    threw = e;
  } finally {
    store.close();
  }
  expect(threw).toBeUndefined();
  return generations ?? [];
};

const request = (
  runtimeKey: string,
  specDigest: string,
  kind: "ModelRun" | "ModelHost",
  allocationGiB: number,
): AdmitRequest => ({ runtimeKey, specDigest, kind, allocationGiB });

const mustAdmit = (
  authority: AdmissionAuthority,
  req: AdmitRequest,
): { claimId: string; fenceToken: string } => {
  const outcome = authority.admit(req);
  expect(outcome.kind).toBe("admitted");
  if (outcome.kind !== "admitted") {
    throw new Error(`expected admitted, got ${outcome.kind}`);
  }
  return { claimId: outcome.claimId, fenceToken: outcome.fenceToken };
};

test("only the tracked, live native birth receives a current generation id", () => {
  const h = openAuthority();
  try {
    const specDigest = "a".repeat(64);
    const { claimId, fenceToken } = mustAdmit(
      h.authority,
      request("worker", specDigest, "ModelHost", 2),
    );
    const recorded = { pid: 42, birthId: "native-birth" };
    h.pidFiles.set("worker", recorded.pid);
    h.observations.set(recorded.pid, { ...recorded, alive: true });
    expect(h.authority.recordGeneration(claimId, fenceToken, recorded)).toBe(true);
    expect(h.authority.readCurrentGenerations()).toEqual([]);
    expect(h.authority.completeReady(claimId, fenceToken)).toBe(true);

    const current = h.authority.readCurrentGenerations();
    expect(current).toMatchObject([
      {
        workload: "worker",
        kind: "ModelHost",
        specDigest,
        pid: 42,
      },
    ]);
    expect(current[0]?.generationId).toMatch(/^[a-f0-9]{64}$/);
    expect(h.authority.readCurrentGenerations()).toEqual(current);
    expect(JSON.stringify(current)).not.toContain(recorded.birthId);

    h.observations.set(recorded.pid, { ...recorded, alive: false });
    expect(h.authority.readCurrentGenerations()).toEqual([]);
    h.observations.set(recorded.pid, { ...recorded, alive: true, birthId: "reused-pid" });
    expect(h.authority.readCurrentGenerations()).toEqual([]);
    h.observations.set(recorded.pid, { ...recorded, alive: true });
    h.pidFiles.set("worker", 43);
    expect(h.authority.readCurrentGenerations()).toEqual([]);
    expect(h.authority.snapshot()).toHaveLength(1);
    h.pidFiles.set("worker", recorded.pid);

    h.observations.set(recorded.pid, { ...recorded, alive: false });
    expect(h.authority.tryRelease(claimId)).toMatchObject({ kind: "released" });
    const nextClaim = mustAdmit(h.authority, request("worker", specDigest, "ModelHost", 2));
    const replacement = { pid: 42, birthId: "native-replacement" };
    expect(h.authority.recordGeneration(nextClaim.claimId, nextClaim.fenceToken, replacement)).toBe(
      true,
    );
    expect(h.authority.completeReady(nextClaim.claimId, nextClaim.fenceToken)).toBe(true);
    expect(h.authority.readCurrentGenerations()).toEqual([]);
    h.observations.set(replacement.pid, { ...replacement, alive: true });
    const next = h.authority.readCurrentGenerations();
    expect(next).toHaveLength(1);
    expect(next[0]?.generationId).not.toBe(current[0]?.generationId);
  } finally {
    h.authority.close();
    h.cleanup();
  }
});

const row = (authority: AdmissionAuthority, claimId: string): AuthorityClaimRow | undefined =>
  authority.snapshot().find((r) => r.claimId === claimId);

const chargedGiB = (authority: AdmissionAuthority): number =>
  authority.snapshot().reduce((sum, r) => sum + r.allocationGiB, 0);

describe("admission-authority", () => {
  test("admit records a pending claim and returns its claimId and fence token", () => {
    const h = openAuthority(24);
    try {
      const outcome = h.authority.admit(request("w-a", "d1", "ModelRun", 8));
      expect(outcome.kind).toBe("admitted");
      if (outcome.kind !== "admitted") {
        throw new Error("not admitted");
      }
      expect(outcome.claimId.length).toBeGreaterThan(0);
      expect(outcome.fenceToken.length).toBeGreaterThan(0);
      expect(outcome.chargedGiB).toBe(8);
      expect(outcome.committedGiB).toBe(8);
      const r = row(h.authority, outcome.claimId);
      expect(r?.state).toBe("pending");
      expect(r?.runtimeKey).toBe("w-a");
      expect(r?.specDigest).toBe("d1");
      expect(r?.kind).toBe("ModelRun");
      expect(r?.allocationGiB).toBe(8);
      expect(r?.generations).toEqual([]);
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("a second identical request joins the same claim and is not double-charged", () => {
    const h = openAuthority(24);
    try {
      const req = request("w-j", "dg", "ModelRun", 8);
      const first = h.authority.admit(req);
      const second = h.authority.admit(req);
      expect(first.kind).toBe("admitted");
      expect(second.kind).toBe("joined");
      if (first.kind === "admitted" && second.kind === "joined") {
        expect(second.claimId).toBe(first.claimId);
      }
      const rows = h.authority.snapshot().filter((r) => r.runtimeKey === "w-j");
      expect(rows.length).toBe(1);
      expect(rows.reduce((s, r) => s + r.allocationGiB, 0)).toBe(8);
      // Only 8 of 24 is charged — a different-key 16 GiB claim must fit exactly.
      const other = h.authority.admit(request("w-k", "dk", "ModelHost", 16));
      expect(other.kind).toBe("admitted");
      if (other.kind === "admitted") {
        expect(other.committedGiB).toBe(24);
      }
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("a different spec on the same key is refused WorkloadBusy", () => {
    const h = openAuthority(24);
    try {
      mustAdmit(h.authority, request("w-b", "d1", "ModelRun", 8));
      const differentDigest = h.authority.admit(request("w-b", "d2", "ModelRun", 8));
      expect(differentDigest.kind).toBe("refuse");
      if (differentDigest.kind === "refuse") {
        expect(differentDigest.reason).toBe("WorkloadBusy");
      }
      // Same digest but a different kind also conflicts — one runtime dir.
      const differentKind = h.authority.admit(request("w-b", "d1", "ModelHost", 8));
      expect(differentKind.kind).toBe("refuse");
      if (differentKind.kind === "refuse") {
        expect(differentKind.reason).toBe("WorkloadBusy");
      }
      expect(chargedGiB(h.authority)).toBe(8);
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("recordGeneration stores the pid evidence", () => {
    const h = openAuthority(24);
    try {
      const { claimId, fenceToken } = mustAdmit(h.authority, request("w-g", "d", "ModelRun", 8));
      expect(
        h.authority.recordGeneration(claimId, "bogus-fence-token", {
          pid: 4100,
          startTimeMs: 700,
        }),
      ).toBe(false);
      expect(
        h.authority.recordGeneration(claimId, fenceToken, { pid: 4100, startTimeMs: 700 }),
      ).toBe(true);
      // A retry generation is captured alongside the first.
      expect(
        h.authority.recordGeneration(claimId, fenceToken, { pid: 4101, startTimeMs: 900 }),
      ).toBe(true);
      const r = row(h.authority, claimId);
      expect(r?.generations).toEqual([
        { pid: 4100, startTimeMs: 700 },
        { pid: 4101, startTimeMs: 900 },
      ]);
      // The evidence is consulted: a recorded pid observed alive keeps the charge.
      expect(h.authority.completeReady(claimId, fenceToken)).toBe(true);
      h.observations.set(4100, { pid: 4100, alive: false, startTimeMs: 700 });
      h.observations.set(4101, { pid: 4101, alive: true, startTimeMs: 900 });
      h.pidFiles.set("w-g", 4101);
      expect(h.authority.tryRelease(claimId)).toMatchObject({
        kind: "retained",
        reason: "live-generation",
      });
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("completeReady with a stale fence token is rejected without mutation", () => {
    const h = openAuthority(24);
    try {
      const { claimId, fenceToken } = mustAdmit(h.authority, request("w-s", "d", "ModelRun", 8));
      expect(h.authority.completeReady(claimId, "bogus-fence-token")).toBe(false);
      expect(row(h.authority, claimId)?.state).toBe("pending");
      expect(h.authority.completeReady(claimId, fenceToken)).toBe(true);
      expect(row(h.authority, claimId)?.state).toBe("resident");
      // The transition rotated the token; the pre-commit token is now stale.
      expect(h.authority.completeReady(claimId, fenceToken)).toBe(false);
      expect(h.authority.failUncertain(claimId, fenceToken, "late timeout")).toBe(false);
      expect(h.authority.recordGeneration(claimId, fenceToken, { pid: 4200 })).toBe(false);
      expect(row(h.authority, claimId)?.state).toBe("resident");
      expect(row(h.authority, claimId)?.generations).toEqual([]);
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("abandoning an unstarted claim frees only its pristine pending reservation", () => {
    const h = openAuthority(12);
    try {
      const pristine = mustAdmit(h.authority, request("pristine", "d", "ModelRun", 4));
      const recorded = mustAdmit(h.authority, request("recorded", "d", "ModelHost", 4));
      const uncertain = mustAdmit(h.authority, request("uncertain", "d", "ModelRun", 4));
      expect(
        h.authority.recordGeneration(recorded.claimId, recorded.fenceToken, { pid: 4251 }),
      ).toBe(true);
      expect(h.authority.failUncertain(uncertain.claimId, uncertain.fenceToken, "test")).toBe(true);

      const before = h.authority.snapshot();
      expect(h.authority.abandonUnstarted(pristine.claimId, "wrong")).toBe(false);
      expect(h.authority.abandonUnstarted(recorded.claimId, recorded.fenceToken)).toBe(false);
      expect(
        h.authority.abandonUnstarted(
          uncertain.claimId,
          row(h.authority, uncertain.claimId)!.fenceToken,
        ),
      ).toBe(false);
      expect(h.authority.snapshot()).toEqual(before);

      const abandoned = h.authority.abandonUnstarted(pristine.claimId, pristine.fenceToken);
      expect(h.authority.admit(request("next", "d", "ModelRun", 4)).kind).toBe("admitted");
      expect(abandoned).toBe(true);
      expect(h.authority.abandonUnstarted(pristine.claimId, pristine.fenceToken)).toBe(false);
      expect(row(h.authority, pristine.claimId)).toBeUndefined();
      expect(row(h.authority, recorded.claimId)?.generations).toEqual([{ pid: 4251 }]);
      expect(row(h.authority, uncertain.claimId)?.state).toBe("uncertain");
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("early ModelHost exit requires its pending fence, matching pid and uncaptured ledger", () => {
    const h = openAuthority(24);
    try {
      const early = mustAdmit(h.authority, request("early", "d", "ModelHost", 20));
      const { claimId, fenceToken } = early;
      const pid = 4252;
      const absent = (): boolean => true;
      expect(h.authority.releaseEarlyExitedModelHost(claimId, fenceToken, pid, absent)).toBe(false);
      h.pidFiles.set("early", pid);
      expect(h.authority.releaseEarlyExitedModelHost(claimId, "stale", pid, absent)).toBe(false);
      expect(h.authority.releaseEarlyExitedModelHost(claimId, fenceToken, pid + 1, absent)).toBe(
        false,
      );
      expect(h.authority.releaseEarlyExitedModelHost(claimId, fenceToken, pid, () => false)).toBe(
        false,
      );
      expect(row(h.authority, claimId)?.state).toBe("pending");
      expect(h.authority.recordGeneration(claimId, fenceToken, { pid })).toBe(true);
      expect(h.authority.releaseEarlyExitedModelHost(claimId, fenceToken, pid, absent)).toBe(false);
      expect(row(h.authority, claimId)?.generations).toEqual([{ pid }]);
      expect(h.authority.failUncertain(claimId, fenceToken, "test")).toBe(true);
      const uncertainFence = row(h.authority, claimId)!.fenceToken;
      expect(h.authority.releaseEarlyExitedModelHost(claimId, uncertainFence, pid, absent)).toBe(
        false,
      );
      expect(row(h.authority, claimId)?.state).toBe("uncertain");
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("timeout or disconnect -> failUncertain keeps the memory charged", () => {
    const h = openAuthority(24);
    try {
      const { claimId, fenceToken } = mustAdmit(h.authority, request("w-u", "d", "ModelRun", 20));
      expect(h.authority.failUncertain(claimId, "bogus-fence-token", "timeout")).toBe(false);
      expect(h.authority.failUncertain(claimId, fenceToken, "readiness timeout")).toBe(true);
      const r = row(h.authority, claimId);
      expect(r?.state).toBe("uncertain");
      expect(r?.allocationGiB).toBe(20);
      // Still charged: only 4 of 24 GiB remains for new claims.
      const over = h.authority.admit(request("w-2", "d2", "ModelHost", 20));
      expect(over.kind).toBe("refuse");
      if (over.kind === "refuse") {
        expect(over.reason).toBe("BudgetExceeded");
      }
      expect(h.authority.admit(request("w-3", "d3", "ModelHost", 4)).kind).toBe("admitted");
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("an uncertain claim stays uncertain and charged even if a later observation looks alive", () => {
    const h = openAuthority(24);
    try {
      const { claimId, fenceToken } = mustAdmit(h.authority, request("w-t", "d", "ModelRun", 8));
      expect(
        h.authority.recordGeneration(claimId, fenceToken, { pid: 4300, startTimeMs: 1000 }),
      ).toBe(true);
      expect(h.authority.failUncertain(claimId, fenceToken, "loader disconnect")).toBe(true);
      // The recorded pid later looks alive and identical — uncertain is
      // terminal in this slice: no repromote, no release on live evidence.
      h.observations.set(4300, { pid: 4300, alive: true, startTimeMs: 1000 });
      h.pidFiles.set("w-t", 4300);
      expect(h.authority.tryRelease(claimId).kind).toBe("retained");
      const r = row(h.authority, claimId);
      expect(r?.state).toBe("uncertain");
      expect(r?.allocationGiB).toBe(8);
      // An uncertain row can never be joined or re-admitted.
      const dup = h.authority.admit(request("w-t", "d", "ModelRun", 8));
      expect(dup.kind).toBe("refuse");
      if (dup.kind === "refuse") {
        expect(dup.reason).toBe("WorkloadBusy");
      }
      const over = h.authority.admit(request("w-z", "dz", "ModelHost", 20));
      expect(over.kind).toBe("refuse");
      if (over.kind === "refuse") {
        expect(over.reason).toBe("BudgetExceeded");
      }
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("tryRelease releases only on verified absence (dead pid, matching identity, consistent pid record)", () => {
    const h = openAuthority(24);
    try {
      const { claimId, fenceToken } = mustAdmit(h.authority, request("w-r", "d", "ModelRun", 8));
      expect(
        h.authority.recordGeneration(claimId, fenceToken, { pid: 4400, startTimeMs: 50 }),
      ).toBe(true);
      expect(h.authority.completeReady(claimId, fenceToken)).toBe(true);
      h.observations.set(4400, { pid: 4400, alive: false, startTimeMs: 50 });
      h.pidFiles.set("w-r", 4400);
      expect(h.authority.tryRelease(claimId).kind).toBe("released");
      expect(row(h.authority, claimId)).toBeUndefined();
      expect(chargedGiB(h.authority)).toBe(0);
      expect(h.authority.tryRelease(claimId).kind).toBe("unknown-claim");
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("verified absence cannot release a pending launch", () => {
    const runtimeKey = "w-loading";
    const generation = { pid: 4450, startTimeMs: 50 };
    let observed = 0;
    const h = openAuthority(8, {
      pidFiles: new Map([[runtimeKey, generation.pid]]),
      observe: () => {
        observed++;
        return { ...generation, alive: false };
      },
    });
    try {
      const pending = mustAdmit(h.authority, request(runtimeKey, "d", "ModelRun", 8));
      expect(h.authority.recordGeneration(pending.claimId, pending.fenceToken, generation)).toBe(
        true,
      );
      expect(h.authority.tryRelease(pending.claimId)).toEqual({
        kind: "retained",
        claimId: pending.claimId,
        reason: "launch-pending",
      });
      expect(observed).toBe(0);
      expect(chargedGiB(h.authority)).toBe(8);
      expect(h.authority.admit(request("new", "d", "ModelHost", 8))).toMatchObject({
        kind: "refuse",
        reason: "BudgetExceeded",
      });
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("stop proof refuses a changed tracked PID or recycled native birth identity", () => {
    const h = openAuthority(24);
    const pid = 4401;
    try {
      const { claimId, fenceToken } = mustAdmit(h.authority, request("w-stop", "d", "ModelRun", 8));
      expect(
        h.authority.recordGeneration(claimId, fenceToken, { pid, birthId: "old-generation" }),
      ).toBe(true);
      expect(h.authority.completeReady(claimId, fenceToken)).toBe(true);
      h.observations.set(pid, { pid, alive: true, birthId: "old-generation" });
      h.pidFiles.set("w-stop", pid + 1);
      expect(h.authority.prepareStopRelease("w-stop", "ModelRun")).toBeUndefined();

      h.pidFiles.set("w-stop", pid);
      h.observations.set(pid, { pid, alive: true, birthId: "new-generation" });
      expect(h.authority.prepareStopRelease("w-stop", "ModelRun")).toBeUndefined();
      h.observations.set(pid, { pid, alive: true, birthId: "old-generation" });
      const proof = h.authority.prepareStopRelease("w-stop", "ModelRun");
      expect(proof?.verifyGeneration(pid)).toBe("alive");
      expect(proof?.verifyGeneration(pid + 1)).toBe("unknown");

      h.observations.set(pid, { pid, alive: true, birthId: "new-generation" });
      expect(proof?.verifyGeneration(pid)).toBe("unknown");
      expect(proof?.release(pid)).toMatchObject({ kind: "retained", reason: "live-generation" });
      expect(chargedGiB(h.authority)).toBe(8);
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("missing detached-group evidence keeps a dead legacy generation charged", () => {
    const h = openAuthority(24, { observeGroup: () => "unknown" });
    const pid = 4401;
    const generation = { pid, birthId: "fixture-generation" };
    try {
      const { claimId, fenceToken } = mustAdmit(
        h.authority,
        request("legacy-group", "d", "ModelRun", 8),
      );
      expect(h.authority.recordGeneration(claimId, fenceToken, generation)).toBe(true);
      expect(h.authority.completeReady(claimId, fenceToken)).toBe(true);
      h.pidFiles.set("legacy-group", pid);
      h.observations.set(pid, { ...generation, alive: true });
      const proof = h.authority.prepareStopRelease("legacy-group", "ModelRun");
      expect(proof?.verifyGeneration(pid)).toBe("alive");

      h.observations.set(pid, { ...generation, alive: false });
      expect(proof?.verifyGeneration(pid)).toBe("unknown");
      expect(h.authority.tryRelease(claimId)).toEqual({
        kind: "retained",
        claimId,
        reason: "unverified-process-group",
      });
      expect(chargedGiB(h.authority)).toBe(8);
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("a vanished pid file or an unidentified dead process does not release", () => {
    const h = openAuthority(24);
    try {
      // Dead with matching identity, but the runtime-dir pid record is gone.
      const gone = mustAdmit(h.authority, request("w-v", "d", "ModelRun", 4));
      expect(
        h.authority.recordGeneration(gone.claimId, gone.fenceToken, {
          pid: 4500,
          startTimeMs: 10,
        }),
      ).toBe(true);
      expect(h.authority.completeReady(gone.claimId, gone.fenceToken)).toBe(true);
      h.observations.set(4500, { pid: 4500, alive: false, startTimeMs: 10 });
      expect(h.authority.tryRelease(gone.claimId)).toMatchObject({
        kind: "retained",
        reason: "pid-record-missing",
      });
      expect(row(h.authority, gone.claimId)).toBeDefined();

      // Dead but unidentifiable — cannot prove the corpse is the recorded one.
      const unidentified = mustAdmit(h.authority, request("w-n", "d", "ModelRun", 4));
      expect(
        h.authority.recordGeneration(unidentified.claimId, unidentified.fenceToken, {
          pid: 4501,
        }),
      ).toBe(true);
      expect(
        h.authority.failUncertain(unidentified.claimId, unidentified.fenceToken, "launch failed"),
      ).toBe(true);
      h.observations.set(4501, { pid: 4501, alive: false });
      h.pidFiles.set("w-n", 4501);
      expect(h.authority.tryRelease(unidentified.claimId)).toMatchObject({
        kind: "retained",
        reason: "unidentified-death",
      });
      expect(row(h.authority, unidentified.claimId)).toBeDefined();

      // The pid record names a process the claim never recorded — conflicting.
      const conflict = mustAdmit(h.authority, request("w-c", "d", "ModelRun", 4));
      expect(
        h.authority.recordGeneration(conflict.claimId, conflict.fenceToken, {
          pid: 4502,
          startTimeMs: 30,
        }),
      ).toBe(true);
      expect(h.authority.completeReady(conflict.claimId, conflict.fenceToken)).toBe(true);
      h.observations.set(4502, { pid: 4502, alive: false, startTimeMs: 30 });
      h.pidFiles.set("w-c", 4599);
      expect(h.authority.tryRelease(conflict.claimId)).toMatchObject({
        kind: "retained",
        reason: "pid-record-conflict",
      });
      expect(row(h.authority, conflict.claimId)).toBeDefined();

      // No generation captured at all — unprovable, stays charged.
      const unproven = mustAdmit(h.authority, request("w-g0", "d", "ModelRun", 4));
      expect(
        h.authority.failUncertain(unproven.claimId, unproven.fenceToken, "launch failed"),
      ).toBe(true);
      h.observations.set(4503, { pid: 4503, alive: false, startTimeMs: 40 });
      h.pidFiles.set("w-g0", 4503);
      expect(h.authority.tryRelease(unproven.claimId)).toMatchObject({
        kind: "retained",
        reason: "no-generation",
      });
      expect(row(h.authority, unproven.claimId)).toBeDefined();

      expect(chargedGiB(h.authority)).toBe(16);
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("a dead parent whose recorded pid has a living matching child observation keeps the charge", () => {
    const h = openAuthority(24);
    try {
      const { claimId, fenceToken } = mustAdmit(h.authority, request("w-p", "d", "ModelRun", 8));
      expect(
        h.authority.recordGeneration(claimId, fenceToken, { pid: 4600, startTimeMs: 100 }),
      ).toBe(true);
      expect(
        h.authority.recordGeneration(claimId, fenceToken, { pid: 4601, startTimeMs: 150 }),
      ).toBe(true);
      // The recorded parent is provably dead; a recorded child survives.
      expect(h.authority.completeReady(claimId, fenceToken)).toBe(true);
      h.observations.set(4600, { pid: 4600, alive: false, startTimeMs: 100 });
      h.observations.set(4601, { pid: 4601, alive: true, startTimeMs: 150 });
      h.pidFiles.set("w-p", 4601);
      expect(h.authority.tryRelease(claimId)).toMatchObject({
        kind: "retained",
        reason: "live-generation",
      });
      expect(row(h.authority, claimId)).toBeDefined();
      const over = h.authority.admit(request("w-q", "dq", "ModelHost", 20));
      expect(over.kind).toBe("refuse");
      if (over.kind === "refuse") {
        expect(over.reason).toBe("BudgetExceeded");
      }
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("after a verified release, a new different-key claim can reuse that capacity", () => {
    const h = openAuthority(24);
    try {
      const { claimId, fenceToken } = mustAdmit(h.authority, request("w-old", "d", "ModelRun", 16));
      expect(h.authority.recordGeneration(claimId, fenceToken, { pid: 4700, startTimeMs: 5 })).toBe(
        true,
      );
      expect(h.authority.completeReady(claimId, fenceToken)).toBe(true);
      const blocked = h.authority.admit(request("w-new", "dn", "ModelHost", 16));
      expect(blocked.kind).toBe("refuse");
      if (blocked.kind === "refuse") {
        expect(blocked.reason).toBe("BudgetExceeded");
      }
      h.observations.set(4700, { pid: 4700, alive: false, startTimeMs: 5 });
      h.pidFiles.set("w-old", 4700);
      expect(h.authority.tryRelease(claimId).kind).toBe("released");
      const freed = h.authority.admit(request("w-new", "dn", "ModelHost", 16));
      expect(freed.kind).toBe("admitted");
      if (freed.kind === "admitted") {
        expect(freed.committedGiB).toBe(16);
      }
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("unknown budget refuses BudgetUnknown and never falls back to unlimited", () => {
    // Open with a real budget, then make the probe report unknown: passing
    // undefined to openAuthority would hit its default and admit.
    const h = openAuthority(24);
    h.budget.value = undefined;
    try {
      const outcome = h.authority.admit(request("w-x", "d", "ModelRun", 4));
      expect(outcome.kind).toBe("refuse");
      if (outcome.kind === "refuse") {
        expect(outcome.reason).toBe("BudgetUnknown");
      }
      expect(h.authority.snapshot()).toEqual([]);
      // When the probe later reports a real figure the same request can admit.
      h.budget.value = 24;
      expect(h.authority.admit(request("w-x", "d", "ModelRun", 4)).kind).toBe("admitted");
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("snapshot returns detached records", () => {
    const h = openAuthority(24);
    try {
      const { claimId, fenceToken } = mustAdmit(h.authority, request("w-d", "d", "ModelRun", 8));
      expect(h.authority.recordGeneration(claimId, fenceToken, { pid: 4800, startTimeMs: 1 })).toBe(
        true,
      );
      const snap = row(h.authority, claimId);
      if (!snap) {
        throw new Error("row missing from snapshot");
      }
      snap.state = "resident";
      snap.allocationGiB = 0;
      snap.fenceToken = "forged";
      snap.generations[0]!.pid = 9999;
      const after = row(h.authority, claimId);
      expect(after?.state).toBe("pending");
      expect(after?.allocationGiB).toBe(8);
      expect(after?.fenceToken).toBe(fenceToken);
      expect(after?.generations[0]?.pid).toBe(4800);
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("an unreadable store yields AuthorityUnavailable on every admit", () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-admission-authority-"));
    const storePath = join(dir, "admission.db");
    writeFileSync(storePath, "this is not a sqlite database — it fails the header check");
    let authority: AdmissionAuthority | undefined;
    let threw: unknown;
    try {
      try {
        authority = openAdmissionAuthority({
          storePath,
          budgetGiB: () => 24,
          observe: () => undefined,
          readPidFile: () => undefined,
          owner: { pid: 9801 },
        });
      } catch (e) {
        threw = e;
      }
      // Degraded, never legacy: open does not throw, every admit refuses.
      expect(threw).toBeUndefined();
      if (authority === undefined) {
        throw new Error("openAdmissionAuthority returned no authority");
      }
      const first = authority.admit(request("w-d1", "d", "ModelRun", 4));
      expect(first.kind).toBe("refuse");
      if (first.kind === "refuse") {
        expect(first.reason).toBe("AuthorityUnavailable");
      }
      const second = authority.admit(request("w-d2", "d", "ModelHost", 4));
      expect(second.kind).toBe("refuse");
      if (second.kind === "refuse") {
        expect(second.reason).toBe("AuthorityUnavailable");
      }
      expect(authority.snapshot()).toEqual([]);
      authority.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the first authority on a fresh store becomes its owner", () => {
    const owner = { pid: 9101, startTimeMs: 111 };
    const h = openAuthority(24, { owner });
    try {
      const recorded = peekOwner(h.storePath);
      expect(recorded?.pid).toBe(owner.pid);
      expect(recorded?.startTimeMs).toBe(owner.startTimeMs);
      expect(h.authority.admit(request("w-a", "d", "ModelRun", 4)).kind).toBe("admitted");
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("a second authority stays degraded while the recorded owner is observed live — it never steals", () => {
    const ownerA = { pid: 9201, startTimeMs: 1000 };
    const h1 = openAuthority(24, { owner: ownerA });
    const pending = mustAdmit(h1.authority, request("w-a", "d", "ModelRun", 8));
    // h2's observer sees the recorded owner alive and identity-matching.
    const observations = new Map<number, ProcessObservation>([
      [ownerA.pid, { pid: ownerA.pid, alive: true, startTimeMs: ownerA.startTimeMs }],
    ]);
    const h2 = openAuthority(24, {
      dir: h1.dir,
      owner: { pid: 9202, startTimeMs: 2000 },
      observations,
    });
    try {
      const denied = h2.authority.admit(request("w-x", "dx", "ModelRun", 4));
      expect(denied.kind).toBe("refuse");
      if (denied.kind === "refuse") {
        expect(denied.reason).toBe("AuthorityUnavailable");
      }
      // The live owner is untouched: its pending row stays pending and it
      // still admits on its own connection.
      expect(row(h1.authority, pending.claimId)?.state).toBe("pending");
      expect(h1.authority.admit(request("w-a2", "d2", "ModelHost", 4)).kind).toBe("admitted");
    } finally {
      h2.authority.close();
      h2.cleanup();
      h1.authority.close();
      h1.cleanup();
    }
  });

  test("a new authority recovers a store whose recorded owner is verified absent", () => {
    const ownerA = { pid: 9301, startTimeMs: 100 };
    const h1 = openAuthority(24, { owner: ownerA });
    const { claimId } = mustAdmit(h1.authority, request("w-p", "d", "ModelRun", 8));
    h1.authority.close();
    const epochBefore = peekEpoch(h1.storePath);
    // Dead, with matching start-time identity: the recorded owner is
    // verified absent, so the newcomer may recover.
    const observations = new Map<number, ProcessObservation>([
      [ownerA.pid, { pid: ownerA.pid, alive: false, startTimeMs: ownerA.startTimeMs }],
    ]);
    const h2 = openAuthority(24, {
      dir: h1.dir,
      owner: { pid: 9302, startTimeMs: 200 },
      observations,
    });
    try {
      expect(peekEpoch(h1.storePath)).toBe(epochBefore + 1);
      expect(peekOwner(h1.storePath)?.pid).toBe(9302);
      const swept = row(h2.authority, claimId);
      expect(swept?.state).toBe("uncertain");
      // The orphan stays charged: 8 GiB against 24 leaves room for 16.
      const over = h2.authority.admit(request("w-big", "db", "ModelHost", 20));
      expect(over.kind).toBe("refuse");
      if (over.kind === "refuse") {
        expect(over.reason).toBe("BudgetExceeded");
      }
      expect(h2.authority.admit(request("w-fit", "df", "ModelRun", 16)).kind).toBe("admitted");
    } finally {
      h2.authority.close();
      h2.cleanup();
      h1.cleanup();
    }
  });

  test("a second recovery contender cannot replace the owner it did not inspect", () => {
    const ownerA = { pid: 9351, startTimeMs: 100 };
    const ownerB = { pid: 9352, startTimeMs: 200 };
    const ownerC = { pid: 9353, startTimeMs: 300 };
    const h1 = openAuthority(24, { owner: ownerA });
    const epochBefore = peekEpoch(h1.storePath);
    const absentA = { pid: ownerA.pid, alive: false, startTimeMs: ownerA.startTimeMs };
    let winner: Harness | undefined;
    h1.authority.close();
    try {
      const contender = openAuthority(24, {
        dir: h1.dir,
        owner: ownerC,
        observe: (pid) => {
          if (pid !== ownerA.pid) return undefined;
          winner = openAuthority(24, {
            dir: h1.dir,
            owner: ownerB,
            observe: (otherPid) => (otherPid === ownerA.pid ? absentA : undefined),
          });
          return absentA;
        },
      });
      try {
        expect(contender.authority.admit(request("loser", "d", "ModelRun", 4))).toMatchObject({
          kind: "refuse",
          reason: "AuthorityUnavailable",
        });
        expect(peekOwner(h1.storePath)).toEqual(ownerB);
        expect(peekEpoch(h1.storePath)).toBe(epochBefore + 1);
        expect(winner?.authority.admit(request("winner", "d", "ModelRun", 4)).kind).toBe(
          "admitted",
        );
      } finally {
        contender.authority.close();
      }
    } finally {
      winner?.authority.close();
      h1.cleanup();
    }
  });

  test.each(["claim", "record", "complete", "fail", "abandon", "release"] as const)(
    "a stale owner cannot %s after its epoch is replaced",
    (operation) => {
      const owner = { pid: 9371, startTimeMs: 10 };
      const h = openAuthority(24, { owner });
      const runtimeKey = "w-stale";
      const generation = { pid: 5371, startTimeMs: 50 };
      const resident = mustAdmit(h.authority, request(runtimeKey, "d", "ModelRun", 8));
      expect(h.authority.recordGeneration(resident.claimId, resident.fenceToken, generation)).toBe(
        true,
      );
      expect(h.authority.completeReady(resident.claimId, resident.fenceToken)).toBe(true);
      h.pidFiles.set(runtimeKey, generation.pid);
      h.observations.set(generation.pid, { ...generation, alive: false });
      const newer = openAuthority(24, {
        dir: h.dir,
        owner: { pid: 9372, startTimeMs: 20 },
        observations: new Map([[owner.pid, { ...owner, alive: false }]]),
      });
      try {
        const pending = mustAdmit(newer.authority, request("pending", "d", "ModelHost", 4));
        const currentResident = row(newer.authority, resident.claimId)!;
        const before = newer.authority.snapshot();
        switch (operation) {
          case "claim":
            expect(h.authority.admit(request("new", "d", "ModelRun", 4))).toMatchObject({
              kind: "refuse",
              reason: "AuthorityUnavailable",
            });
            break;
          case "record":
            expect(
              h.authority.recordGeneration(resident.claimId, currentResident.fenceToken, {
                pid: 5372,
              }),
            ).toBe(false);
            break;
          case "complete":
            expect(h.authority.completeReady(pending.claimId, pending.fenceToken)).toBe(false);
            break;
          case "fail":
            expect(h.authority.failUncertain(pending.claimId, pending.fenceToken, "failed")).toBe(
              false,
            );
            break;
          case "abandon":
            expect(h.authority.abandonUnstarted(pending.claimId, pending.fenceToken)).toBe(false);
            break;
          case "release":
            expect(h.authority.tryRelease(resident.claimId)).toMatchObject({
              kind: "retained",
              reason: "release-cas-failed",
            });
            break;
        }
        expect(newer.authority.snapshot()).toEqual(before);
      } finally {
        newer.authority.close();
        h.authority.close();
        h.cleanup();
      }
    },
  );

  test("release retains a claim when a generation is appended during absence proof", () => {
    const runtimeKey = "w-release-race";
    const owner = { pid: 9361, startTimeMs: 10 };
    const h = openAuthority(24, { owner });
    const { claimId, fenceToken } = mustAdmit(h.authority, request(runtimeKey, "d", "ModelRun", 8));
    const original = { pid: 5361, startTimeMs: 50 };
    const concurrent = { pid: 5362, startTimeMs: 60 };
    let settledFence = "";
    let appended = false;
    const release = openAuthority(24, {
      dir: h.dir,
      owner,
      pidFiles: new Map([[runtimeKey, original.pid]]),
      observe: (pid) => {
        if (pid !== original.pid) return undefined;
        appended = h.authority.recordGeneration(claimId, settledFence, concurrent);
        return { ...original, alive: false };
      },
    });
    try {
      expect(h.authority.recordGeneration(claimId, fenceToken, original)).toBe(true);
      expect(h.authority.completeReady(claimId, fenceToken)).toBe(true);
      const settled = row(h.authority, claimId)!;
      settledFence = settled.fenceToken;
      expect(release.authority.tryRelease(claimId)).toMatchObject({
        kind: "retained",
        reason: "release-cas-failed",
      });
      expect(appended).toBe(true);
      expect(row(h.authority, claimId)).toMatchObject({
        fenceToken: settledFence,
        generationVersion: settled.generationVersion + 1,
        generations: [original, concurrent],
      });
    } finally {
      release.authority.close();
      h.authority.close();
      h.cleanup();
    }
  });

  test("an unidentifiable recorded owner leaves the new authority degraded and the epoch untouched", () => {
    const ownerA = { pid: 9401, startTimeMs: 50 };
    const h1 = openAuthority(24, { owner: ownerA });
    h1.authority.close();
    const epochBefore = peekEpoch(h1.storePath);
    // No observation for the recorded pid — it cannot be identified, so
    // the newcomer degrades rather than stealing on a timeout.
    const h2 = openAuthority(24, { dir: h1.dir, owner: { pid: 9402 } });
    try {
      const denied = h2.authority.admit(request("w-x", "d", "ModelRun", 4));
      expect(denied.kind).toBe("refuse");
      if (denied.kind === "refuse") {
        expect(denied.reason).toBe("AuthorityUnavailable");
      }
      expect(peekEpoch(h1.storePath)).toBe(epochBefore);
      expect(peekOwner(h1.storePath)?.pid).toBe(ownerA.pid);
    } finally {
      h2.authority.close();
      h2.cleanup();
      h1.cleanup();
    }
  });

  test("reopening with the same owner identity stays owner and does not rotate the epoch", () => {
    const owner = { pid: 9501, startTimeMs: 500 };
    const h1 = openAuthority(24, { owner });
    const { claimId } = mustAdmit(h1.authority, request("w-p", "d", "ModelRun", 8));
    h1.authority.close();
    const epochBefore = peekEpoch(h1.storePath);
    const h2 = openAuthority(24, { dir: h1.dir, owner });
    try {
      expect(peekEpoch(h1.storePath)).toBe(epochBefore);
      // Still the owner's own in-flight row: pending, not swept.
      expect(row(h2.authority, claimId)?.state).toBe("pending");
      expect(h2.authority.admit(request("w-2", "d2", "ModelHost", 4)).kind).toBe("admitted");
    } finally {
      h2.authority.close();
      h2.cleanup();
      h1.cleanup();
    }
  });

  test("recorded generations survive an authority close and reopen under the same owner", () => {
    const owner = { pid: 9601, startTimeMs: 700 };
    const h1 = openAuthority(24, { owner });
    const { claimId, fenceToken } = mustAdmit(h1.authority, request("w-pg", "d", "ModelRun", 8));
    expect(h1.authority.recordGeneration(claimId, fenceToken, { pid: 5100, startTimeMs: 90 })).toBe(
      true,
    );
    expect(
      h1.authority.recordGeneration(claimId, fenceToken, {
        pid: 5101,
        startTimeMs: 120,
        executable: "llama-server",
      }),
    ).toBe(true);
    h1.authority.close();
    const h2 = openAuthority(24, { dir: h1.dir, owner });
    try {
      const reopened = row(h2.authority, claimId);
      expect(reopened?.state).toBe("pending");
      expect(reopened?.generations).toEqual([
        { pid: 5100, startTimeMs: 90 },
        { pid: 5101, startTimeMs: 120, executable: "llama-server" },
      ]);
    } finally {
      h2.authority.close();
      h2.cleanup();
      h1.cleanup();
    }
  });

  test("a claim with persisted generations releases after reopen on verified absence and a matching pid record", () => {
    const owner = { pid: 9602, startTimeMs: 300 };
    const h1 = openAuthority(24, { owner });
    const { claimId, fenceToken } = mustAdmit(h1.authority, request("w-pr", "d", "ModelRun", 8));
    expect(h1.authority.recordGeneration(claimId, fenceToken, { pid: 5200, startTimeMs: 40 })).toBe(
      true,
    );
    expect(h1.authority.recordGeneration(claimId, fenceToken, { pid: 5201, startTimeMs: 55 })).toBe(
      true,
    );
    expect(h1.authority.completeReady(claimId, fenceToken)).toBe(true);
    h1.authority.close();
    // Every recorded generation is verified absent and the runtime-dir
    // pid record names one of them — the restart loses no evidence.
    const observations = new Map<number, ProcessObservation>([
      [5200, { pid: 5200, alive: false, startTimeMs: 40 }],
      [5201, { pid: 5201, alive: false, startTimeMs: 55 }],
    ]);
    const pidFiles = new Map<string, number>([["w-pr", 5201]]);
    const h2 = openAuthority(24, { dir: h1.dir, owner, observations, pidFiles });
    try {
      expect(h2.authority.tryRelease(claimId).kind).toBe("released");
      expect(row(h2.authority, claimId)).toBeUndefined();
    } finally {
      h2.authority.close();
      h2.cleanup();
      h1.cleanup();
    }
  });

  test("a verified release deletes the claim's persisted generations", () => {
    const h = openAuthority(24);
    try {
      const { claimId, fenceToken } = mustAdmit(h.authority, request("w-rg", "d", "ModelRun", 8));
      expect(
        h.authority.recordGeneration(claimId, fenceToken, { pid: 5300, startTimeMs: 15 }),
      ).toBe(true);
      expect(h.authority.completeReady(claimId, fenceToken)).toBe(true);
      h.observations.set(5300, { pid: 5300, alive: false, startTimeMs: 15 });
      h.pidFiles.set("w-rg", 5300);
      expect(h.authority.tryRelease(claimId).kind).toBe("released");
      expect(row(h.authority, claimId)).toBeUndefined();
      // A reopened store shows no generation rows for the released claim.
      expect(peekGenerations(h.storePath, claimId)).toEqual([]);
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });

  test("a ledger degraded after open keeps the authority snapshot empty and admits refusing", () => {
    const h = openAuthority(24);
    try {
      mustAdmit(h.authority, request("w-dg", "d", "ModelRun", 4));
      // A second, already-open store connection observes the same
      // degradation — opened before the damage so its open-time schema
      // check cannot recreate what is about to be dropped.
      const peek = peekStore(h.storePath);
      const raw = new Database(h.storePath);
      try {
        raw.run("DROP TABLE claims");
      } finally {
        raw.close();
      }
      try {
        // The store layer fails closed: a ledger read error is a typed
        // failure, not a silently empty ledger.
        expect(() => peek.snapshot()).toThrow(AuthorityUnavailableError);
      } finally {
        peek.close();
      }
      // The authority stays a degraded managed surface: the typed failure
      // still yields the documented empty snapshot, and admits keep
      // refusing AuthorityUnavailable rather than crashing.
      expect(h.authority.snapshot()).toEqual([]);
      const denied = h.authority.admit(request("w-dg2", "d", "ModelRun", 4));
      expect(denied.kind).toBe("refuse");
      if (denied.kind === "refuse") {
        expect(denied.reason).toBe("AuthorityUnavailable");
      }
    } finally {
      h.authority.close();
      h.cleanup();
    }
  });
});

const atomicWakeGeneration = { pid: 4100, birthId: "atomic-wake-generation" };
const atomicWake = { workload: "waking", specDigest: "atomic-spec", ...atomicWakeGeneration };

type AtomicAllocationFixture = {
  authority: AdmissionAuthority;
  side: AdmissionStore;
  verify: { owner: boolean; budget?: () => void; generation?: () => void };
  [Symbol.dispose](): void;
};

function atomicAllocationFixture(): AtomicAllocationFixture {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-atomic-credit-"));
  const path = join(dir, "admission.db");
  const verify: AtomicAllocationFixture["verify"] = { owner: true };
  const authority = openAdmissionAuthority({
    storePath: path,
    owner: { pid: 4101, birthId: "atomic-owner" },
    budgetGiB(): number {
      verify.budget?.();
      return 24;
    },
    observe: (pid): ProcessObservation | undefined => {
      if (pid !== atomicWakeGeneration.pid) return undefined;
      verify.generation?.();
      return { ...atomicWakeGeneration, alive: true };
    },
    readPidFile: (name) => (name === atomicWake.workload ? atomicWakeGeneration.pid : undefined),
    nativeAllocationFence: { verifyOwner: () => verify.owner },
  });
  const side = openAdmissionStore({ path, requireExisting: true });
  return {
    authority,
    side,
    verify,
    [Symbol.dispose](): void {
      side.close();
      authority.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function recordAtomicResident(f: AtomicAllocationFixture, workload: string): void {
  const result = f.authority.admit({
    runtimeKey: workload,
    specDigest: atomicWake.specDigest,
    kind: "ModelHost",
    allocationGiB: 8,
  });
  if (result.kind !== "admitted") throw new Error("fixture claim refused");
  if (
    workload === atomicWake.workload &&
    !f.authority.recordGeneration(result.claimId, result.fenceToken, atomicWakeGeneration)
  ) {
    throw new Error("fixture generation refused");
  }
  if (!f.authority.completeReady(result.claimId, result.fenceToken))
    throw new Error("fixture ready refused");
}

function parkAtomicFixture(
  f: AtomicAllocationFixture,
  workload: string,
  residualGiB: number,
): ClaimRow {
  const resident = f.side.snapshot().find((claim) => claim.runtimeKey === workload);
  if (resident === undefined) throw new Error("fixture resident missing");
  const starting = f.side.transitionNative(resident, { kind: "begin-park" });
  if (starting === undefined) throw new Error("fixture park intent refused");
  const parked = f.side.transitionNative(starting, { kind: "park", residualGiB });
  if (parked === undefined) throw new Error("fixture park refused");
  return parked;
}

test("admission rechecks parked credit against the claims locked for insertion", () => {
  using f = atomicAllocationFixture();
  recordAtomicResident(f, "other");
  f.verify.budget = (): void => {
    parkAtomicFixture(f, "other", 2);
  };
  const result = f.authority.admit({
    runtimeKey: "would-overcommit",
    specDigest: "fixture",
    kind: "ModelHost",
    allocationGiB: 20,
  });
  expect(result).toMatchObject({ kind: "refuse", reason: "ManagedNativeCreditUnverified" });
  expect(f.side.snapshot()).toMatchObject([{ runtimeKey: "other", allocationGiB: 2 }]);
});

test.each(["reserve", "dispatch"] as const)(
  "native %s rechecks parked credit after its generation observation",
  (kind) => {
    using f = atomicAllocationFixture();
    recordAtomicResident(f, atomicWake.workload);
    recordAtomicResident(f, "other");
    const parked = parkAtomicFixture(f, atomicWake.workload, 8);
    const limits = { ledgerCeilingGiB: 24, launchHeadroomGiB: 24 };
    const expected =
      kind === "reserve"
        ? parked
        : f.authority.transitionNative(atomicWake, parked, { kind: "reserve", limits });
    if (expected === undefined) throw new Error("fixture native reservation refused");
    f.verify.generation = (): void => {
      parkAtomicFixture(f, "other", 2);
    };
    expect(f.authority.transitionNative(atomicWake, expected, { kind, limits })).toBeUndefined();
    expect(f.side.snapshot().find((claim) => claim.runtimeKey === "other")?.allocationGiB).toBe(2);
    expect(
      f.side.snapshot().find((claim) => claim.runtimeKey === atomicWake.workload)?.native?.phase,
    ).toBe(kind === "reserve" ? "parked" : "reserved");
  },
);

test("direct allocation and native reserve refuse a lost owner journal while recovery remains available", () => {
  using f = atomicAllocationFixture();
  recordAtomicResident(f, atomicWake.workload);
  const parked = parkAtomicFixture(f, atomicWake.workload, 8);
  const limits = { ledgerCeilingGiB: 24, launchHeadroomGiB: 24 };
  f.verify.owner = false;
  expect(
    f.authority.admit({
      runtimeKey: "new-work",
      specDigest: "fixture",
      kind: "ModelHost",
      allocationGiB: 4,
    }),
  ).toMatchObject({ kind: "refuse", reason: "AuthorityUnavailable" });
  expect(
    f.authority.transitionNative(atomicWake, parked, { kind: "reserve", limits }),
  ).toBeUndefined();
  expect(f.authority.transitionNative(atomicWake, parked, { kind: "uncertain" })).toMatchObject({
    state: "uncertain",
    allocationGiB: 8,
  });
});
