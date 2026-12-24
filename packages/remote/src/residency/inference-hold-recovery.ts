import type { GenerationRecord } from "@llamactl/core/residency/generation-evidence";

import { formatHostForUrl } from "@llamactl/core/engines";
// Verified recovery for the durable inference hold and the owner's in-memory
// execution-group fence. Every check fails closed: slot state, process
// generation and in-flight execution must all be affirmative before any hold
// row is deleted or a fence is reset.
import { readBoundedText } from "@llamactl/fleet-supervisor/peer-fetch";
import { z } from "zod";

import type { InferenceHoldGenerationEvidence, InferenceHolds } from "./inference-holds.js";
import type { OwnerAdmission, OwnerAdmissionRecoveryGroup } from "./owner-admission.js";

export type { InferenceHoldGenerationEvidence } from "./inference-holds.js";

export interface InferenceHoldSlot {
  id: number;
  isProcessing: boolean;
}

export interface InferenceHoldEngineEndpoint {
  host: string;
  port: number;
  engine: string;
}

export function evidenceForInferenceHoldGenerations(
  generations: readonly GenerationRecord[],
  routePid: number | undefined,
  judge: (generation: GenerationRecord) => "alive" | "dead" | "unknown",
): InferenceHoldGenerationEvidence | undefined {
  if (generations.length === 0) return undefined;
  const unique = [
    ...new Map(generations.map((generation) => [JSON.stringify(generation), generation])).values(),
  ];
  const verdicts = unique.map((generation) => judge(generation));
  if (verdicts.every((verdict) => verdict === "dead")) return "gone";
  return unique.length === 1 && verdicts[0] === "alive" && routePid === unique[0]?.pid
    ? "unchanged"
    : "changed";
}

export interface InferenceHoldRecoveryTarget {
  inspectInferenceHoldGeneration?: (
    workload: string,
    recorded?: readonly GenerationRecord[],
  ) => InferenceHoldGenerationEvidence | undefined;
  readManagedEndpoint?: (workload: string) => InferenceHoldEngineEndpoint | undefined;
}

export interface InferenceHoldRecoveryInput {
  workload: string;
  reason?: string;
  endpointPort?: number;
  idleReads?: number;
  intervalMs?: number;
}

export type InferenceHoldRecoveryRefusalReason =
  | "engine_unreachable"
  | "slot_processing"
  | "engine_generation_changed"
  | "execution_in_flight"
  | "idle_unverifiable"
  | "verification_failed";

export interface InferenceHoldRecoveryResult {
  ok: boolean;
  outcome: "resolved" | "refused" | "failed" | "not_cleared";
  workload: string;
  group?: string;
  holdsDeleted?: number;
  auditSeq?: number;
  fenceCleared?: boolean;
  verification?: {
    idleReads?: number;
    engineGeneration?: InferenceHoldGenerationEvidence;
    observedSlots?: InferenceHoldSlot[];
  };
  refusal?: { reason: InferenceHoldRecoveryRefusalReason | "invalid_input"; detail: string };
  error?: string;
}

export interface InferenceHoldRecoveryPreview {
  ok: boolean;
  outcome: "would_resolve" | "would_not_clear" | "refused" | "failed";
  workload: string;
  group?: string;
  wouldDeleteHoldIds?: string[];
  wouldClearFence?: boolean;
  verification?: InferenceHoldRecoveryResult["verification"];
  refusal?: InferenceHoldRecoveryResult["refusal"];
  error?: string;
}

type ReadSlots = (
  read: number,
  endpoint: InferenceHoldEngineEndpoint,
) => Promise<InferenceHoldSlot[] | undefined>;
type RecoveryOptions = {
  readSlots?: ReadSlots;
  sleep?: (ms: number) => Promise<void>;
};

export interface InferenceHoldRecovery {
  resolve(
    input: InferenceHoldRecoveryInput & { reason: string },
  ): Promise<InferenceHoldRecoveryResult>;
  /** Runs resolve's verification and reports what it would delete and clear, changing nothing. */
  preview(input: InferenceHoldRecoveryInput): Promise<InferenceHoldRecoveryPreview>;
  verify(input: InferenceHoldRecoveryInput): Promise<boolean>;
  handleFenced(group: string, workload: string | undefined): void;
}

const slotsSchema = z
  .array(z.object({ id: z.number().int().nonnegative(), is_processing: z.boolean() }))
  .min(1)
  .max(256);

async function readLlamaCppSlots(
  _read: number,
  endpoint: { host: string; port: number },
): Promise<InferenceHoldSlot[] | undefined> {
  const dialHost =
    endpoint.host === "0.0.0.0"
      ? "127.0.0.1"
      : endpoint.host === "127.0.0.1" || endpoint.host === "::1" || endpoint.host === "localhost"
        ? endpoint.host
        : undefined;
  if (dialHost === undefined) return undefined;
  const signal = AbortSignal.timeout(1000);
  try {
    const response = await fetch(
      new URL(`http://${formatHostForUrl(dialHost)}:${String(endpoint.port)}/slots`),
      {
        signal,
        redirect: "error",
      },
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const body: unknown = JSON.parse(
      await readBoundedText(response, 2 * 1024 * 1024, "engine slots"),
    );
    const parsed = slotsSchema.safeParse(body);
    if (!parsed.success || new Set(parsed.data.map(({ id }) => id)).size !== parsed.data.length) {
      return undefined;
    }
    return parsed.data.map((slot) => ({ id: slot.id, isProcessing: slot.is_processing }));
  } catch {
    return undefined;
  }
}

function validSlots(slots: InferenceHoldSlot[]): boolean {
  return (
    slots.length > 0 &&
    slots.length <= 256 &&
    new Set(slots.map(({ id }) => id)).size === slots.length &&
    slots.every(
      (slot) => Number.isInteger(slot.id) && slot.id >= 0 && typeof slot.isProcessing === "boolean",
    )
  );
}

function refusal(
  workload: string,
  reason: InferenceHoldRecoveryRefusalReason,
  detail: string,
  verification?: InferenceHoldRecoveryResult["verification"],
): InferenceHoldRecoveryResult {
  return {
    ok: false,
    outcome: "refused",
    workload,
    fenceCleared: false,
    refusal: { reason, detail },
    ...(verification === undefined ? {} : { verification }),
  };
}

// Only a group that is running the workload or serves its engine port can be
// the one it fenced; a node's only group is not evidence of either.
function selectGroup(
  groups: readonly OwnerAdmissionRecoveryGroup[],
  workload: string,
  endpointPort: number | undefined,
): OwnerAdmissionRecoveryGroup | undefined {
  const executing = groups.filter((group) => group.executingWorkloads.includes(workload));
  if (executing.length > 0) return executing[0];
  const byPort =
    endpointPort === undefined
      ? []
      : groups.filter(
          (group) =>
            group.foregroundPorts.includes(endpointPort) ||
            group.backgroundPorts.includes(endpointPort),
        );
  return byPort.length === 1 ? byPort[0] : undefined;
}

type RecoveryHolds = Pick<
  InferenceHolds,
  "state" | "recordedGenerations" | "resolvePrior" | "previewPrior" | "allClear"
>;
type RecoveryOwner = Pick<
  OwnerAdmission,
  "recoverySnapshot" | "clearFence" | "releaseResolvedHolds"
>;

type VerifiedWorkload = {
  group: OwnerAdmissionRecoveryGroup;
  evidence: InferenceHoldGenerationEvidence;
  idleReads: number;
};

type RecoveryDeps = {
  holds: RecoveryHolds;
  owner: RecoveryOwner;
  target: InferenceHoldRecoveryTarget;
  readSlots: ReadSlots;
  sleep: (ms: number) => Promise<void>;
  automatic: Set<string>;
  automaticBlocked: Set<string>;
  automaticWorkloads: Map<string, Set<string>>;
  automaticVersions: Map<string, number>;
};

function verificationEndpoint(
  deps: RecoveryDeps,
  input: InferenceHoldRecoveryInput,
): InferenceHoldEngineEndpoint | undefined {
  return input.endpointPort === undefined
    ? deps.target.readManagedEndpoint?.(input.workload)
    : { host: "127.0.0.1", port: input.endpointPort, engine: "llamacpp" };
}

function endpointIsValid(endpoint: InferenceHoldEngineEndpoint): boolean {
  return Number.isInteger(endpoint.port) && endpoint.port >= 1 && endpoint.port <= 65535;
}

function verifiedExecutionGroup(
  deps: RecoveryDeps,
  workload: string,
  endpointPort: number,
): { group: OwnerAdmissionRecoveryGroup } | InferenceHoldRecoveryResult {
  const groups = deps.owner.recoverySnapshot();
  const group = selectGroup(groups, workload, endpointPort);
  if (group === undefined) {
    return refusal(workload, "verification_failed", "the workload execution group is unavailable");
  }
  if (group.executingWorkloads.includes(workload)) {
    return refusal(
      workload,
      "execution_in_flight",
      "an execution in the current owner incarnation is still in flight",
    );
  }
  if (deps.holds.state(workload) === "unknown") {
    return refusal(
      workload,
      "verification_failed",
      "the durable inference-hold journal state is unknown",
    );
  }
  return { group };
}

function initialGenerationEvidence(
  deps: RecoveryDeps,
  workload: string,
): { evidence: InferenceHoldGenerationEvidence } | InferenceHoldRecoveryResult {
  const evidence =
    deps.target.inspectInferenceHoldGeneration?.(
      workload,
      deps.holds.recordedGenerations?.(workload),
    ) ?? "changed";
  if (evidence === "changed") {
    return refusal(
      workload,
      "engine_generation_changed",
      "the recorded engine process identity changed and the prior generation is not proven gone",
    );
  }
  return { evidence };
}

async function verifyIdleSlots(
  deps: RecoveryDeps,
  workload: string,
  endpoint: InferenceHoldEngineEndpoint,
  idleReads: number,
  intervalMs: number,
): Promise<InferenceHoldRecoveryResult | undefined> {
  if (endpoint.engine !== "llamacpp") {
    return refusal(
      workload,
      "idle_unverifiable",
      "the workload engine has no verifiable slot-state reader",
    );
  }
  for (let read = 1; read <= idleReads; read++) {
    const slots = await deps.readSlots(read, endpoint).catch(() => undefined);
    if (slots === undefined) {
      return refusal(
        workload,
        "engine_unreachable",
        "the workload engine did not return verifiable slot state",
      );
    }
    if (!validSlots(slots)) {
      return refusal(
        workload,
        "verification_failed",
        "the workload engine returned malformed slot state",
      );
    }
    if (slots.some((slot) => slot.isProcessing)) {
      return refusal(workload, "slot_processing", "at least one engine slot is still processing", {
        observedSlots: slots,
      });
    }
    if (read < idleReads) await deps.sleep(intervalMs);
  }
  return undefined;
}

function unchangedDuringVerification(
  deps: RecoveryDeps,
  workload: string,
  group: OwnerAdmissionRecoveryGroup,
): InferenceHoldRecoveryResult | undefined {
  const after = deps.owner.recoverySnapshot().find((candidate) => candidate.group === group.group);
  if (after?.executingWorkloads.includes(workload) === true) {
    return refusal(
      workload,
      "execution_in_flight",
      "an execution in the current owner incarnation started during verification",
    );
  }
  const afterEvidence =
    deps.target.inspectInferenceHoldGeneration?.(
      workload,
      deps.holds.recordedGenerations?.(workload),
    ) ?? "changed";
  if (afterEvidence === "changed") {
    return refusal(
      workload,
      "engine_generation_changed",
      "the recorded engine process identity changed during verification",
    );
  }
  return undefined;
}

async function verifyWorkload(
  deps: RecoveryDeps,
  input: InferenceHoldRecoveryInput,
): Promise<VerifiedWorkload | InferenceHoldRecoveryResult> {
  const workload = input.workload;
  const endpoint = verificationEndpoint(deps, input);
  if (endpoint === undefined || !endpointIsValid(endpoint)) {
    return refusal(workload, "verification_failed", "the workload engine endpoint is unavailable");
  }
  const groupResult = verifiedExecutionGroup(deps, workload, endpoint.port);
  if ("outcome" in groupResult) return groupResult;
  const evidenceResult = initialGenerationEvidence(deps, workload);
  if ("outcome" in evidenceResult) return evidenceResult;
  const idleReads = input.idleReads ?? 3;
  const idleFailure = await verifyIdleSlots(
    deps,
    workload,
    endpoint,
    idleReads,
    input.intervalMs ?? 1000,
  );
  if (idleFailure !== undefined) return idleFailure;
  const changed = unchangedDuringVerification(deps, workload, groupResult.group);
  if (changed !== undefined) return changed;
  return { group: groupResult.group, evidence: evidenceResult.evidence, idleReads };
}

function verificationDetails(verified: VerifiedWorkload): {
  idleReads: number;
  engineGeneration: InferenceHoldGenerationEvidence;
} {
  return {
    idleReads: verified.idleReads,
    engineGeneration: verified.evidence,
  };
}

function settledHoldIdsFor(verified: VerifiedWorkload, workload: string): string[] {
  return verified.group.settledHolds
    .filter((hold) => hold.workload === workload)
    .map((hold) => hold.holdId);
}

function resolveVerifiedHold(
  deps: RecoveryDeps,
  workload: string,
  reason: string,
  verified: VerifiedWorkload,
): InferenceHoldRecoveryResult {
  const resolution = deps.holds.resolvePrior?.(workload, reason, {
    currentIncarnationHoldIds: settledHoldIdsFor(verified, workload),
    verification: {
      engineGeneration: verified.evidence,
      idleReads: verified.idleReads,
    },
  });
  if (resolution === undefined) {
    return {
      ok: false,
      outcome: "failed",
      workload,
      error: "the durable inference-hold journal refused the resolution",
      verification: verificationDetails(verified),
    };
  }
  deps.owner.releaseResolvedHolds(verified.group.group, workload, resolution.deletedHoldIds);
  const current = deps.owner
    .recoverySnapshot()
    .find((candidate) => candidate.group === verified.group.group);
  const requiresClear = current?.fenced === true;
  const fenceCleared =
    requiresClear && deps.holds.allClear?.(verified.group.group) === true
      ? deps.owner.clearFence(verified.group.group)
      : false;
  if (requiresClear && !fenceCleared) {
    return {
      ok: false,
      outcome: "not_cleared",
      workload,
      group: verified.group.group,
      holdsDeleted: resolution.deleted,
      auditSeq: resolution.auditSeq,
      fenceCleared: false,
      error: "the execution group fence remains active",
      verification: verificationDetails(verified),
    };
  }
  return {
    ok: true,
    outcome: "resolved",
    workload,
    group: verified.group.group,
    holdsDeleted: resolution.deleted,
    auditSeq: resolution.auditSeq,
    fenceCleared,
    verification: verificationDetails(verified),
  };
}

// Mirrors resolveVerifiedHold without deleting rows, releasing leases,
// clearing the fence or writing the audit row.
function previewVerifiedHold(
  deps: RecoveryDeps,
  workload: string,
  verified: VerifiedWorkload,
): InferenceHoldRecoveryPreview {
  const group = verified.group.group;
  const preview = deps.holds.previewPrior?.(workload, {
    currentIncarnationHoldIds: settledHoldIdsFor(verified, workload),
    group,
  });
  if (preview === undefined) {
    return {
      ok: false,
      outcome: "failed",
      workload,
      error: "the durable inference-hold journal could not be read",
      verification: verificationDetails(verified),
    };
  }
  const current = deps.owner.recoverySnapshot().find((candidate) => candidate.group === group);
  const requiresClear = current?.fenced === true;
  const wouldClearFence =
    requiresClear &&
    preview.groupClearAfter &&
    !current.stopping &&
    current.queued === 0 &&
    current.executing === 0;
  const shape = {
    workload,
    group,
    wouldDeleteHoldIds: [...preview.holdIds],
    wouldClearFence,
    verification: verificationDetails(verified),
  };
  return requiresClear && !wouldClearFence
    ? {
        ok: false,
        outcome: "would_not_clear",
        ...shape,
        error: "the execution group fence would remain active",
      }
    : { ok: true, outcome: "would_resolve", ...shape };
}

async function previewInferenceHold(
  deps: RecoveryDeps,
  input: InferenceHoldRecoveryInput,
): Promise<InferenceHoldRecoveryPreview> {
  const workload = input.workload.trim();
  if (workload.length === 0) {
    return {
      ok: false,
      outcome: "refused",
      workload: input.workload,
      refusal: { reason: "invalid_input", detail: "workload is required" },
    };
  }
  const verified = await verifyWorkload(deps, { ...input, workload }).catch(
    (error: unknown): InferenceHoldRecoveryResult =>
      refusal(
        workload,
        "verification_failed",
        error instanceof Error ? error.message : "verification failed",
      ),
  );
  if ("outcome" in verified) {
    const { outcome, refusal: refused, verification, error } = verified;
    return {
      ok: false,
      outcome: outcome === "refused" ? "refused" : "failed",
      workload,
      ...(refused === undefined ? {} : { refusal: refused }),
      ...(verification === undefined ? {} : { verification }),
      ...(error === undefined ? {} : { error }),
    };
  }
  return previewVerifiedHold(deps, workload, verified);
}

async function resolveInferenceHold(
  deps: RecoveryDeps,
  input: InferenceHoldRecoveryInput & { reason: string },
): Promise<InferenceHoldRecoveryResult> {
  const workload = input.workload.trim();
  const reason = input.reason.trim();
  if (workload.length === 0 || reason.length === 0) {
    return {
      ok: false,
      outcome: "refused",
      workload: input.workload,
      refusal: { reason: "invalid_input", detail: "workload and reason are required" },
    };
  }
  const verified = await verifyWorkload(deps, { ...input, workload }).catch(
    (error: unknown): InferenceHoldRecoveryResult =>
      refusal(
        workload,
        "verification_failed",
        error instanceof Error ? error.message : "verification failed",
      ),
  );
  if ("outcome" in verified) return verified;
  return resolveVerifiedHold(deps, workload, reason, verified);
}

async function verifyInferenceHold(
  deps: RecoveryDeps,
  input: InferenceHoldRecoveryInput,
): Promise<boolean> {
  const verified = await verifyWorkload(deps, input).catch(() =>
    refusal(input.workload, "verification_failed", "verification failed"),
  );
  if ("outcome" in verified) return false;
  return deps.owner.clearFence(verified.group.group);
}

type AutomaticVerification = "complete" | "incomplete" | "unrecoverable";

async function verifyAutomaticWorkloads(
  deps: RecoveryDeps,
  groupName: string,
  config: { idleReads: number; intervalMs: number },
): Promise<AutomaticVerification> {
  for (const fencedWorkload of [...(deps.automaticWorkloads.get(groupName) ?? [])]) {
    const verified = await verifyWorkload(deps, {
      workload: fencedWorkload,
      idleReads: config.idleReads,
      intervalMs: config.intervalMs,
    }).catch(() => refusal(fencedWorkload, "verification_failed", "verification failed"));
    if ("outcome" in verified) {
      return verified.refusal?.reason === "idle_unverifiable" ? "unrecoverable" : "incomplete";
    }
  }
  return "complete";
}

function automaticLoopStopped(deps: RecoveryDeps, groupName: string): boolean {
  const current = deps.owner.recoverySnapshot().find((candidate) => candidate.group === groupName);
  return current?.fenced !== true || current.stopping || deps.automaticBlocked.has(groupName);
}

async function runAutomaticUnfence(
  deps: RecoveryDeps,
  groupName: string,
  config: { idleReads: number; intervalMs: number },
): Promise<void> {
  try {
    for (;;) {
      if (automaticLoopStopped(deps, groupName)) break;
      // Another in-flight failure can implicate a workload while these reads are awaited.
      const version = deps.automaticVersions.get(groupName) ?? 0;
      const verification = await verifyAutomaticWorkloads(deps, groupName, config);
      if (verification === "unrecoverable") break;
      if (
        verification === "complete" &&
        (deps.automaticVersions.get(groupName) ?? 0) === version &&
        deps.owner.clearFence(groupName)
      )
        break;
      await deps.sleep(config.intervalMs);
    }
  } finally {
    deps.automatic.delete(groupName);
    deps.automaticWorkloads.delete(groupName);
    deps.automaticVersions.delete(groupName);
  }
}

function noteFencedWorkload(deps: RecoveryDeps, groupName: string, workload: string): void {
  let workloads = deps.automaticWorkloads.get(groupName);
  if (workloads === undefined) {
    workloads = new Set<string>();
    deps.automaticWorkloads.set(groupName, workloads);
  }
  workloads.add(workload);
  deps.automaticVersions.set(groupName, (deps.automaticVersions.get(groupName) ?? 0) + 1);
}

function handleFencedWorkload(
  deps: RecoveryDeps,
  groupName: string,
  workload: string | undefined,
): void {
  if (workload === undefined) {
    deps.automaticBlocked.add(groupName);
    return;
  }
  if (deps.automaticBlocked.has(groupName)) return;
  const group = deps.owner.recoverySnapshot().find((candidate) => candidate.group === groupName);
  const config = group?.autoUnfence;
  if (group?.fenced !== true || config === undefined) return;
  noteFencedWorkload(deps, groupName, workload);
  if (deps.automatic.has(groupName)) return;
  deps.automatic.add(groupName);
  void runAutomaticUnfence(deps, groupName, config);
}

export function createInferenceHoldRecovery(
  holds: RecoveryHolds,
  owner: RecoveryOwner,
  target: InferenceHoldRecoveryTarget,
  options: RecoveryOptions = {},
): InferenceHoldRecovery {
  const deps: RecoveryDeps = {
    holds,
    owner,
    target,
    readSlots: options.readSlots ?? readLlamaCppSlots,
    sleep: options.sleep ?? ((ms: number): Promise<void> => Bun.sleep(ms)),
    automatic: new Set<string>(),
    automaticBlocked: new Set<string>(),
    automaticWorkloads: new Map<string, Set<string>>(),
    automaticVersions: new Map<string, number>(),
  };
  return {
    resolve: (input) => resolveInferenceHold(deps, input),
    preview: (input) => previewInferenceHold(deps, input),
    verify: (input) => verifyInferenceHold(deps, input),
    handleFenced: (group, workload): void => {
      handleFencedWorkload(deps, group, workload);
    },
  };
}
