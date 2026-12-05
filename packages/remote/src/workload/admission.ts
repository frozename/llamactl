import type { ResolvedEnv } from "@llamactl/core";
import type { MeasuredEnvelope } from "@llamactl/core/resources/memory";

import {
  type AdmissionReservation,
  admitAgainstFiniteBudget,
  capacityBudgetGiB,
  evaluateManagedAdmission,
  type ManagedAdmissionClaim,
  type ManagedAdmissionDecision,
  type ManagedClaimState,
  type ManagedWorkloadKind,
  resolveResidencyPolicy,
} from "@llamactl/core/residency/admission";
import { totalmem } from "node:os";
import { join } from "node:path";

import type { ModelHostManifest } from "./modelhost-schema.js";
import type { NodeRunResidency } from "./noderun-schema.js";
import type { ModelRun } from "./schema.js";

import { readdirSync, statSync } from "../safe-fs.js";

const MODEL_HOST_MEMORY_HEURISTIC_MULTIPLIER = 2;

export interface AdmissionInput {
  nodeName: string;
  /** null means the budget could not be verified — never Infinity. */
  nodeBudgetGiB: number | null;
  livingManifests: ModelRun[];
  incoming: ModelRun;
  forceAdmit: boolean;
  /** False when the caller has no way to honor the llamactl.io/force-admit
   *  annotation (e.g. the ModelHost apply path), so refusal guidance must
   *  not prescribe it. Defaults to true. */
  supportsForceAdmit?: boolean;
  /** Alias-aware node equality; defaults to name equality. */
  sameNode?: (otherNode: string) => boolean;
}

export interface ReservationBreakdownItem {
  name: string;
  expectedMemoryGiB: number;
}

export type AdmissionResult =
  | { ok: true; reservedAfter: number; budget: number | null }
  | {
      ok: false;
      kind: "invalid-reservation";
      invalid: AdmissionReservation[];
      reason: string;
    }
  | {
      ok: false;
      kind: "unknown-budget";
      reservedAfter: number;
      reason: string;
    }
  | {
      ok: false;
      kind: "over-budget";
      reservedAfter: number;
      budget: number;
      reason: string;
      breakdown: ReservationBreakdownItem[];
    };

export function reservedForNodeBreakdown(
  manifests: ModelRun[],
  nodeName: string,
  sameNode: (otherNode: string) => boolean = (other) => other === nodeName,
): ReservationBreakdownItem[] {
  const items: ReservationBreakdownItem[] = [];
  for (const m of manifests) {
    if (!sameNode(m.spec.node)) continue;
    if (!m.spec.enabled) continue;
    const expectedMemoryGiB = m.spec.resources?.expectedMemoryGiB ?? 0;
    if (expectedMemoryGiB > 0) items.push({ name: m.metadata.name, expectedMemoryGiB });
  }
  return items;
}

export function sumReservedForNode(manifests: ModelRun[], nodeName: string): number {
  return reservedForNodeBreakdown(manifests, nodeName).reduce(
    (sum, item) => sum + item.expectedMemoryGiB,
    0,
  );
}

/**
 * Sizes a node's admission budget: an explicit `nodeBudgetFromManifest`
 * (NodeRun spec.budget.memoryGiB) always wins; otherwise the computed
 * budget is the residency safety margin times the node's memory
 * (`nodeMemBytes`, else the controller's own RAM). `residency` is the
 * NodeRun spec.residency; only safetyMarginRatio is read and an absent
 * one falls back to DEFAULT_RESIDENCY_POLICY (0.75). apply, the
 * reconciler, the router views and apply, the CLI direct-apply and
 * enable/disable paths, and `llamactl expose` all pass it.
 */
export function defaultNodeBudgetGiB(
  nodeBudgetFromManifest?: number,
  nodeMemBytes?: number | null,
  residency?: NodeRunResidency | null,
): number {
  if (typeof nodeBudgetFromManifest === "number") return nodeBudgetFromManifest;
  const ratio = resolveResidencyPolicy(
    residency?.safetyMarginRatio === undefined
      ? null
      : { safetyMarginRatio: residency.safetyMarginRatio },
  ).safetyMarginRatio;
  if (typeof nodeMemBytes === "number" && Number.isFinite(nodeMemBytes) && nodeMemBytes > 0) {
    return capacityBudgetGiB(nodeMemBytes, ratio);
  }
  return capacityBudgetGiB(totalmem(), ratio);
}

function formatAdmissionBreakdown(
  nodeName: string,
  budget: number,
  incoming: ReservationBreakdownItem,
  living: ReservationBreakdownItem[],
  reservedAfter: number,
  supportsForceAdmit: boolean,
): string {
  const livingDesc =
    living.length > 0
      ? living.map((i) => `'${i.name}' ${i.expectedMemoryGiB.toFixed(1)} GiB`).join(", ")
      : "(none)";
  const levers = supportsForceAdmit
    ? `the llamactl.io/force-admit annotation (set by apply --force) is the explicit legacy override that admits past this budget; free capacity with --evict <name> or raise the node budget (NodeRun spec.budget.memoryGiB; default NodeRun spec.residency.safetyMarginRatio x total RAM, 75% unless set)`
    : `free capacity by removing or disabling other workloads on this node, or raise the node budget (NodeRun spec.budget.memoryGiB; default NodeRun spec.residency.safetyMarginRatio x total RAM, 75% unless set)`;
  return [
    `node '${nodeName}' would reserve ${reservedAfter.toFixed(1)} GiB after adding '${incoming.name}' (${incoming.expectedMemoryGiB.toFixed(1)} GiB) to existing: ${livingDesc}`,
    `Budget is ${budget.toFixed(1)} GiB`,
    levers,
  ].join(". ");
}

function formatInvalidReservationReason(
  nodeName: string,
  invalid: AdmissionReservation[],
  supportsForceAdmit: boolean,
): string {
  const names = invalid.map((i) => `'${i.name}' (${String(i.expectedMemoryGiB)})`).join(", ");
  const forceNote = supportsForceAdmit
    ? ` The llamactl.io/force-admit annotation overrides a finite budget, it does not launder an invalid quantity`
    : "";
  return [
    `node '${nodeName}' has invalid reservation quantities: ${names}`,
    `expectedMemoryGiB must be a finite non-negative number; refusing to sum NaN or infinities into the accounting`,
    `Correct spec.resources.expectedMemoryGiB in the named manifests.${forceNote}`,
  ].join(". ");
}

function formatUnknownBudgetReason(
  nodeName: string,
  incoming: ReservationBreakdownItem,
  reservedAfter: number,
  supportsForceAdmit: boolean,
): string {
  const parts = [
    `node '${nodeName}' memory budget is unknown; refusing to charge '${incoming.name}' (${incoming.expectedMemoryGiB.toFixed(1)} GiB) against it (declared reservations after this workload: ${reservedAfter.toFixed(1)} GiB)`,
    `Declare a budget with NodeRun spec.budget.memoryGiB, or make the target node's reported memory reachable (llamactl node test ${nodeName})`,
  ];
  if (supportsForceAdmit) {
    parts.push(`The llamactl.io/force-admit annotation is the explicit escape hatch`);
  }
  return parts.join(". ");
}

export function computeNodeBudget(input: AdmissionInput): AdmissionResult {
  const supportsForceAdmit = input.supportsForceAdmit ?? true;
  const sameNode = input.sameNode ?? ((other: string): boolean => other === input.nodeName);
  // Raw quantities go to core validation unfiltered: a NaN or negative
  // living reservation must surface as a structured refusal, not be
  // silently dropped by the display-side positive filter.
  const rawLiving: AdmissionReservation[] = [];
  for (const m of input.livingManifests) {
    if (!sameNode(m.spec.node)) continue;
    if (!m.spec.enabled) continue;
    rawLiving.push({
      name: m.metadata.name,
      expectedMemoryGiB: m.spec.resources?.expectedMemoryGiB ?? 0,
    });
  }
  const livingItems = reservedForNodeBreakdown(
    input.livingManifests,
    input.nodeName,
    input.sameNode,
  );
  const incomingMemory = input.incoming.spec.resources?.expectedMemoryGiB ?? 0;
  const incomingItem = { name: input.incoming.metadata.name, expectedMemoryGiB: incomingMemory };
  const decision = admitAgainstFiniteBudget({
    budgetGiB: input.nodeBudgetGiB,
    living: rawLiving,
    incoming: incomingItem,
    forceAdmit: input.forceAdmit,
  });
  if (decision.ok) {
    return { ok: true, reservedAfter: decision.reservedAfterGiB, budget: decision.budgetGiB };
  }
  if (decision.kind === "invalid-reservation") {
    return {
      ok: false,
      kind: "invalid-reservation",
      invalid: decision.invalid,
      reason: formatInvalidReservationReason(input.nodeName, decision.invalid, supportsForceAdmit),
    };
  }
  if (decision.kind === "unknown-budget") {
    return {
      ok: false,
      kind: "unknown-budget",
      reservedAfter: decision.reservedAfterGiB,
      reason: formatUnknownBudgetReason(
        input.nodeName,
        incomingItem,
        decision.reservedAfterGiB,
        supportsForceAdmit,
      ),
    };
  }
  return {
    ok: false,
    kind: "over-budget",
    reservedAfter: decision.reservedAfterGiB,
    budget: decision.budgetGiB,
    reason: formatAdmissionBreakdown(
      input.nodeName,
      decision.budgetGiB,
      incomingItem,
      livingItems,
      decision.reservedAfterGiB,
      supportsForceAdmit,
    ),
    breakdown: decision.contributors,
  };
}

export type WorkloadMemoryEstimateBasis = "heuristic-gguf-1.1" | "none";

export interface MemoryCharge<Basis extends string> {
  gib: number | null;
  basis: Basis;
}

export type WorkloadMemoryCharge = MemoryCharge<WorkloadMemoryEstimateBasis>;

export function estimateWorkloadMemoryCharge(
  manifest: ModelRun,
  resolved: ResolvedEnv,
): WorkloadMemoryCharge {
  if (manifest.spec.gateway) return { gib: null, basis: "none" };
  if (manifest.spec.target.kind !== "rel") return { gib: null, basis: "none" };
  const ggufPath = join(resolved.LLAMA_CPP_MODELS, manifest.spec.target.value);
  try {
    const sz = statSync(ggufPath).size;
    return { gib: (sz * 1.1) / 1024 ** 3, basis: "heuristic-gguf-1.1" };
  } catch {
    return { gib: null, basis: "none" };
  }
}

export function estimateWorkloadMemoryGiB(
  manifest: ModelRun,
  resolved: ResolvedEnv,
): number | null {
  return estimateWorkloadMemoryCharge(manifest, resolved).gib;
}

function pathSizeBytes(path: string): number {
  const st = statSync(path);
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const entry of readdirSync(path)) {
    total += pathSizeBytes(join(path, entry));
  }
  return total;
}

// Structural param (not ModelHostManifest) so the supervisor migration gate and
// `llamactl admit` share this single resolver instead of re-deriving the rule.
export function declaredModelHostMemoryGiB(manifest: {
  spec?: {
    resources?:
      | { expectedMemoryGiB?: number | undefined; residentGiB?: number | undefined }
      | undefined;
  };
}): number | null {
  const resident = manifest.spec?.resources?.residentGiB;
  const expected = manifest.spec?.resources?.expectedMemoryGiB;
  if (resident !== undefined && expected !== undefined) return Math.max(resident, expected);
  return resident ?? expected ?? null;
}

export type ModelHostMemoryEstimateBasis = "declared" | "heuristic-dir-2x" | "none";

export type ModelHostMemoryCharge = MemoryCharge<ModelHostMemoryEstimateBasis>;

export function estimateModelHostMemoryCharge(
  manifest: ModelHostManifest,
  resolved: ResolvedEnv,
): ModelHostMemoryCharge {
  const declared = declaredModelHostMemoryGiB(manifest);
  if (declared !== null) return { gib: declared, basis: "declared" };
  if (manifest.spec.resources?.diskBackedGiB !== undefined) return { gib: null, basis: "none" };
  const rel = manifest.spec.hostedModels[0]?.rel;
  if (!rel) return { gib: null, basis: "none" };
  try {
    return {
      gib:
        (pathSizeBytes(join(resolved.LLAMA_CPP_MODELS, rel)) *
          MODEL_HOST_MEMORY_HEURISTIC_MULTIPLIER) /
        1024 ** 3,
      basis: "heuristic-dir-2x",
    };
  } catch {
    return { gib: null, basis: "none" };
  }
}

export function estimateModelHostMemoryGiB(
  manifest: ModelHostManifest,
  resolved: ResolvedEnv,
): number | null {
  return estimateModelHostMemoryCharge(manifest, resolved).gib;
}

/** #277 DF-04: a stale or key-mismatched measured envelope is worse than no
 *  envelope — it charges a workload against memory it does not use. Default
 *  max age for a measured calibration envelope; an envelope stamped older
 *  than this is ignored and admission falls back to the declared estimate. */
export const DEFAULT_MEASURED_ENVELOPE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type MeasuredEnvelopeIgnoredReason =
  | "not-measured"
  | "invalid-bytes"
  | "missing-key"
  | "missing-measured-at"
  | "missing-candidate-key"
  | "key-mismatch"
  | "invalid-freshness-input"
  | "future-measured-at"
  | "stale";

export type MeasuredEnvelopeAdmissibility =
  | { usable: true; envelopeBytes: number }
  | { usable: false; reason: MeasuredEnvelopeIgnoredReason };

type EnvelopeShape =
  | { ok: true; envelopeBytes: number; key: string; measuredAtMs: number }
  | {
      ok: false;
      reason: Extract<
        MeasuredEnvelopeIgnoredReason,
        "not-measured" | "invalid-bytes" | "missing-key" | "missing-measured-at"
      >;
    };

// Defensive runtime read of the envelope's own fields: the schema narrows
// provenance to the literal "measured", but a hand-built, future or older-
// producer envelope could carry another provenance, a non-finite byte count or
// no `measuredAtMs` at all. Shape is validated before identity or freshness.
function inspectMeasuredEnvelope(view: Record<string, unknown>): EnvelopeShape {
  if (view["known"] !== true || view["provenance"] !== "measured") {
    return { ok: false, reason: "not-measured" };
  }
  const envelopeBytes = view["envelopeBytes"];
  if (typeof envelopeBytes !== "number" || !Number.isFinite(envelopeBytes) || envelopeBytes < 0) {
    return { ok: false, reason: "invalid-bytes" };
  }
  const key = view["key"];
  if (typeof key !== "string" || key.trim() === "") {
    return { ok: false, reason: "missing-key" };
  }
  const measuredAtMs = view["measuredAtMs"];
  if (typeof measuredAtMs !== "number" || !Number.isFinite(measuredAtMs)) {
    return { ok: false, reason: "missing-measured-at" };
  }
  return { ok: true, envelopeBytes, key, measuredAtMs };
}

/**
 * #277 DF-04: decide, purely and synchronously, whether a measured envelope
 * may be charged against a candidate workload. The order is fixed: shape
 * checks (a measured envelope with finite bytes, a key and a finite
 * `measuredAtMs` stamp), then identity (does the envelope's calibration key
 * belong to this candidate), then freshness (valid clock inputs, a stamp not
 * in the future and within max age). An envelope missing `measuredAtMs`
 * from an older producer fails the shape check and is ignored, not trusted. Each
 * refusal names exactly one reason so the caller can log why a real
 * measurement was ignored.
 */
export function measuredEnvelopeAdmissibility(input: {
  envelope: MeasuredEnvelope;
  candidateKey?: string | undefined;
  nowMs: number;
  maxAgeMs: number;
}): MeasuredEnvelopeAdmissibility {
  const shape = inspectMeasuredEnvelope(input.envelope);
  if (!shape.ok) return { usable: false, reason: shape.reason };
  const candidateKey = input.candidateKey;
  if (typeof candidateKey !== "string" || candidateKey.trim() === "") {
    return { usable: false, reason: "missing-candidate-key" };
  }
  if (shape.key !== candidateKey) {
    return { usable: false, reason: "key-mismatch" };
  }
  if (!Number.isFinite(input.nowMs) || !Number.isFinite(input.maxAgeMs) || input.maxAgeMs <= 0) {
    return { usable: false, reason: "invalid-freshness-input" };
  }
  if (shape.measuredAtMs > input.nowMs) {
    return { usable: false, reason: "future-measured-at" };
  }
  if (input.nowMs - shape.measuredAtMs > input.maxAgeMs) {
    return { usable: false, reason: "stale" };
  }
  return { usable: true, envelopeBytes: shape.envelopeBytes };
}

export interface ModelHostAdmissionChargeGiBInput {
  estimateGiB: number | null;
  residencyPolicyPresent: boolean;
  envelope: MeasuredEnvelope | null | undefined;
  candidateKey?: string | undefined;
  nowMs?: number | undefined;
  maxAgeMs?: number | undefined;
}

export type ModelHostAdmissionChargeInput<
  EstimateBasis extends string = ModelHostMemoryEstimateBasis,
> = ModelHostAdmissionChargeGiBInput & {
  estimateBasis: EstimateBasis;
};

export type ModelHostAdmissionCharge<EstimateBasis extends string = ModelHostMemoryEstimateBasis> =
  MemoryCharge<EstimateBasis | "measured"> & {
    measuredIgnored?: MeasuredEnvelopeIgnoredReason;
  };

/** #277 DF-04: with a NodeRun residency policy and a usable measured
 *  calibration envelope, admission charges max(declared estimate,
 *  measured envelope). No policy, or no/unknown/invalid measurement,
 *  returns the estimate unchanged. Stale, key-mismatched or legacy
 *  (un-stamped) envelopes fall back to the estimate;
 *  {@link measuredEnvelopeAdmissibility} names the reason. Never lowers
 *  the declared charge. The envelope's `envelopeBytes` (peak + calibration
 *  overhead) is the conservative stand-in for the p95 named in the issue. */
export function modelHostAdmissionCharge<EstimateBasis extends string>(
  input: ModelHostAdmissionChargeInput<EstimateBasis>,
): ModelHostAdmissionCharge<EstimateBasis> {
  const estimate = { gib: input.estimateGiB, basis: input.estimateBasis };
  const { residencyPolicyPresent, envelope } = input;
  if (!residencyPolicyPresent) return estimate;
  if (envelope === null || envelope === undefined) return estimate;
  const admissibility = measuredEnvelopeAdmissibility({
    envelope,
    candidateKey: input.candidateKey,
    nowMs: input.nowMs ?? Date.now(),
    maxAgeMs: input.maxAgeMs ?? DEFAULT_MEASURED_ENVELOPE_MAX_AGE_MS,
  });
  if (!admissibility.usable) {
    return { ...estimate, measuredIgnored: admissibility.reason };
  }
  const measuredGiB = admissibility.envelopeBytes / 1024 ** 3;
  if (estimate.gib === null || measuredGiB > estimate.gib) {
    return { gib: measuredGiB, basis: "measured" };
  }
  return { gib: Math.max(estimate.gib, measuredGiB), basis: estimate.basis };
}

export function modelHostAdmissionChargeGiB(
  input: ModelHostAdmissionChargeGiBInput,
): number | null {
  return modelHostAdmissionCharge({
    ...input,
    estimateBasis: input.estimateGiB === null ? "none" : "declared",
  }).gib;
}

/**
 * Handle for one admitted pending claim. Pending transitions: pending ->
 * resident, pending -> uncertain, pending -> released via
 * `releaseUnstarted`. `demoteUncertain` retires an unconfirmed outcome by
 * moving resident -> uncertain (a no-op for pending, uncertain and
 * released; pending -> uncertain stays `markUncertain`).
 * `releaseVerified` removes a resident or uncertain claim from the
 * ledger — valid only after a confirmed release, such as a confirmed
 * native unload, and never after an ambiguous outcome. Resident claims
 * stay absorbing for the apply path, which never calls these two.
 * `restateAllocation` rewrites a held claim's billed allocation from
 * observed residency — like `adopt`, it is a record, not an admission, so
 * it runs no budget check (a no-op once released).
 */
export interface TargetAdmissionClaimHandle {
  claimId: string;
  state(): ManagedClaimState | "released";
  markResident(): void;
  markUncertain(): void;
  releaseUnstarted(): void;
  demoteUncertain(): void;
  releaseVerified(): void;
  restateAllocation(allocationGiB: number | undefined): void;
}

type ClaimFinder = (targetIdentity: string, claimId: string) => ManagedAdmissionClaim | undefined;

// Shared by tryClaim and adopt: one claim ledger per target, created on
// first touch.
function targetClaimList(
  claimsByTarget: Map<string, ManagedAdmissionClaim[]>,
  targetIdentity: string,
): ManagedAdmissionClaim[] {
  let list = claimsByTarget.get(targetIdentity);
  if (list === undefined) {
    list = [];
    claimsByTarget.set(targetIdentity, list);
  }
  return list;
}

// The one `${targetIdentity}#${seq}` sequence, advanced only by an insert so
// claim ids stay stable across refusals.
function nextClaimId(nextClaimSeq: Map<string, number>, targetIdentity: string): string {
  const seq = (nextClaimSeq.get(targetIdentity) ?? 0) + 1;
  nextClaimSeq.set(targetIdentity, seq);
  return `${targetIdentity}#${String(seq)}`;
}

// Resolves the handle by claim id against the live ledger, so a claim that
// was spliced out stops answering to every transition.
function makeClaimHandle(
  list: ManagedAdmissionClaim[],
  targetIdentity: string,
  claimId: string,
  findClaim: ClaimFinder,
): TargetAdmissionClaimHandle {
  return {
    claimId,
    state: (): ManagedClaimState | "released" =>
      findClaim(targetIdentity, claimId)?.state ?? "released",
    markResident: (): void => {
      const c = findClaim(targetIdentity, claimId);
      if (c?.state === "pending") c.state = "resident";
    },
    markUncertain: (): void => {
      const c = findClaim(targetIdentity, claimId);
      if (c?.state === "pending") c.state = "uncertain";
    },
    releaseUnstarted: (): void => {
      const idx = list.findIndex((c) => c.claimId === claimId);
      if (idx >= 0 && list[idx]?.state === "pending") list.splice(idx, 1);
    },
    demoteUncertain: (): void => {
      const c = findClaim(targetIdentity, claimId);
      if (c?.state === "resident") c.state = "uncertain";
    },
    releaseVerified: (): void => {
      const idx = list.findIndex((c) => c.claimId === claimId);
      const held = idx >= 0 ? list[idx]?.state : undefined;
      if (idx >= 0 && (held === "resident" || held === "uncertain")) list.splice(idx, 1);
    },
    restateAllocation: (allocationGiB: number | undefined): void => {
      const c = findClaim(targetIdentity, claimId);
      if (c !== undefined) c.allocationGiB = allocationGiB;
    },
  };
}

/**
 * In-process, synchronous target-owned pending admission (DF-01 #274,
 * E-1 slice). One claim ledger per resolved target identity; the check
 * and the claim insert happen in the same synchronous call so two
 * concurrent applies cannot both fit the same budget.
 */
export interface TargetAdmissionAuthority {
  tryClaim(input: {
    targetIdentity: string;
    runtimeKey: string;
    specDigest: string;
    kind: ManagedWorkloadKind;
    allocationGiB: number | undefined;
    budgetGiB: number | undefined;
    /** Committed (living) reservations already charged against the
     *  target, merged with the pending ledger for evaluation. */
    living?: readonly ManagedAdmissionClaim[];
  }): { decision: ManagedAdmissionDecision; handle: TargetAdmissionClaimHandle | null };
  /** Records residency already observed on the target. This is not an
   *  admission, so it runs no budget and no claim-limit check: refusing it
   *  would only hide memory that is in use. When the ledger already holds a
   *  claim for the same runtimeKey it inserts nothing and returns
   *  `{ handle: null, heldBy: claimId }`, so one runtime is never charged
   *  twice and the holder keeps the claim. */
  adopt(input: {
    targetIdentity: string;
    runtimeKey: string;
    specDigest: string;
    kind: ManagedWorkloadKind;
    allocationGiB: number | undefined;
    state: ManagedClaimState;
  }): { handle: TargetAdmissionClaimHandle | null; heldBy: string | null };
  snapshot(targetIdentity: string): readonly ManagedAdmissionClaim[];
}

export function createTargetAdmissionAuthority(): TargetAdmissionAuthority {
  const claimsByTarget = new Map<string, ManagedAdmissionClaim[]>();
  const nextClaimSeq = new Map<string, number>();

  const findClaim: ClaimFinder = (targetIdentity, claimId) =>
    claimsByTarget.get(targetIdentity)?.find((c) => c.claimId === claimId);

  return {
    tryClaim(input): {
      decision: ManagedAdmissionDecision;
      handle: TargetAdmissionClaimHandle | null;
    } {
      const list = targetClaimList(claimsByTarget, input.targetIdentity);
      // The ledger must charge committed manifests together with pending
      // claims, deduplicated by runtimeKey so one workload is never
      // charged twice. Ledger claims come first: an in-flight pending or
      // resident claim keeps its state over the store-derived projection.
      const seenRuntimeKeys = new Set<string>();
      const claims: ManagedAdmissionClaim[] = [];
      for (const c of [...list, ...(input.living ?? [])]) {
        if (seenRuntimeKeys.has(c.runtimeKey)) continue;
        seenRuntimeKeys.add(c.runtimeKey);
        claims.push(c);
      }
      const decision = evaluateManagedAdmission({
        budgetGiB: input.budgetGiB,
        claims,
        incoming: {
          runtimeKey: input.runtimeKey,
          specDigest: input.specDigest,
          allocationGiB: input.allocationGiB,
          kind: input.kind,
        },
      });
      if (decision.kind !== "admit") return { decision, handle: null };
      const claimId = nextClaimId(nextClaimSeq, input.targetIdentity);
      const claim: ManagedAdmissionClaim = {
        claimId,
        runtimeKey: input.runtimeKey,
        specDigest: input.specDigest,
        state: "pending",
        allocationGiB: input.allocationGiB,
        kind: input.kind,
      };
      list.push(claim);
      const handle = makeClaimHandle(list, input.targetIdentity, claimId, findClaim);
      return { decision, handle };
    },
    adopt(input): { handle: TargetAdmissionClaimHandle | null; heldBy: string | null } {
      const list = targetClaimList(claimsByTarget, input.targetIdentity);
      const held = list.find((c) => c.runtimeKey === input.runtimeKey);
      if (held !== undefined) return { handle: null, heldBy: held.claimId };
      const claimId = nextClaimId(nextClaimSeq, input.targetIdentity);
      list.push({
        claimId,
        runtimeKey: input.runtimeKey,
        specDigest: input.specDigest,
        state: input.state,
        allocationGiB: input.allocationGiB,
        kind: input.kind,
      });
      return {
        handle: makeClaimHandle(list, input.targetIdentity, claimId, findClaim),
        heldBy: null,
      };
    },
    snapshot(targetIdentity): readonly ManagedAdmissionClaim[] {
      return (claimsByTarget.get(targetIdentity) ?? []).map((c) => ({ ...c }));
    },
  };
}
