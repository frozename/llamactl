// Verified recovery for the durable inference hold and the owner's in-memory
// execution-group fence. Every check fails closed: slot state, process
// generation and in-flight execution must all be affirmative before any hold
// row is deleted or a fence is reset.
import { readBoundedText } from "@llamactl/fleet-supervisor/peer-fetch";
import { z } from "zod";

import { formatHostForUrl } from "@llamactl/core/engines";
import type { GenerationRecord } from "@llamactl/core/residency/generation-evidence";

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
  if (byPort.length === 1) return byPort[0];
  return groups.length === 1 ? groups[0] : undefined;
}

export function createInferenceHoldRecovery(
  holds: Pick<InferenceHolds, "state" | "recordedGenerations" | "resolvePrior" | "allClear">,
  owner: Pick<OwnerAdmission, "recoverySnapshot" | "clearFence" | "releaseResolvedHolds">,
  target: InferenceHoldRecoveryTarget,
  options: RecoveryOptions = {},
): InferenceHoldRecovery {
  const readSlots = options.readSlots ?? readLlamaCppSlots;
  const sleep = options.sleep ?? ((ms: number): Promise<void> => Bun.sleep(ms));
  const automatic = new Set<string>();
  const automaticBlocked = new Set<string>();
  const automaticWorkloads = new Map<string, Set<string>>();
  const automaticVersions = new Map<string, number>();

  const verifyWorkload = async (
    input: InferenceHoldRecoveryInput,
  ): Promise<
    | {
        group: OwnerAdmissionRecoveryGroup;
        evidence: InferenceHoldGenerationEvidence;
        idleReads: number;
      }
    | InferenceHoldRecoveryResult
  > => {
    const workload = input.workload;
    const endpoint =
      input.endpointPort === undefined
        ? target.readManagedEndpoint?.(workload)
        : { host: "127.0.0.1", port: input.endpointPort, engine: "llamacpp" };
    if (
      endpoint === undefined ||
      !Number.isInteger(endpoint.port) ||
      endpoint.port < 1 ||
      endpoint.port > 65535
    ) {
      return refusal(
        workload,
        "verification_failed",
        "the workload engine endpoint is unavailable",
      );
    }
    const groups = owner.recoverySnapshot();
    const group = selectGroup(groups, workload, endpoint.port);
    if (group === undefined) {
      return refusal(
        workload,
        "verification_failed",
        "the workload execution group is unavailable",
      );
    }
    if (group.executingWorkloads.includes(workload)) {
      return refusal(
        workload,
        "execution_in_flight",
        "an execution in the current owner incarnation is still in flight",
      );
    }
    if (holds.state(workload) === "unknown") {
      return refusal(
        workload,
        "verification_failed",
        "the durable inference-hold journal state is unknown",
      );
    }
    const recorded = holds.recordedGenerations?.(workload);
    const evidence = target.inspectInferenceHoldGeneration?.(workload, recorded) ?? "changed";
    if (evidence === "changed") {
      return refusal(
        workload,
        "engine_generation_changed",
        "the recorded engine process identity changed and the prior generation is not proven gone",
      );
    }
    const idleReads = input.idleReads ?? 3;
    const intervalMs = input.intervalMs ?? 1000;
    if (endpoint.engine !== undefined && endpoint.engine !== "llamacpp") {
      return refusal(
        workload,
        "idle_unverifiable",
        "the workload engine has no verifiable slot-state reader",
      );
    }
    for (let read = 1; read <= idleReads; read++) {
      const slots = await readSlots(read, endpoint).catch(() => undefined);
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
        return refusal(
          workload,
          "slot_processing",
          "at least one engine slot is still processing",
          {
            observedSlots: slots,
          },
        );
      }
      if (read < idleReads) await sleep(intervalMs);
    }
    const after = owner.recoverySnapshot().find((candidate) => candidate.group === group.group);
    if (after?.executingWorkloads.includes(workload) === true) {
      return refusal(
        workload,
        "execution_in_flight",
        "an execution in the current owner incarnation started during verification",
      );
    }
    const afterEvidence =
      target.inspectInferenceHoldGeneration?.(workload, holds.recordedGenerations?.(workload)) ??
      "changed";
    if (afterEvidence === "changed") {
      return refusal(
        workload,
        "engine_generation_changed",
        "the recorded engine process identity changed during verification",
      );
    }
    return { group, evidence, idleReads };
  };

  const api: InferenceHoldRecovery = {
    async resolve(input) {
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
      const verified = await verifyWorkload({ ...input, workload }).catch(
        (error: unknown): InferenceHoldRecoveryResult =>
          refusal(
            workload,
            "verification_failed",
            error instanceof Error ? error.message : "verification failed",
          ),
      );
      if ("outcome" in verified) return verified;
      const resolution = holds.resolvePrior?.(workload, reason, {
        currentIncarnationHoldIds: verified.group.settledHolds
          .filter((hold) => hold.workload === workload)
          .map((hold) => hold.holdId),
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
          verification: {
            idleReads: verified.idleReads,
            engineGeneration: verified.evidence,
          },
        };
      }
      owner.releaseResolvedHolds(verified.group.group, workload, resolution.deletedHoldIds);
      const current = owner
        .recoverySnapshot()
        .find((candidate) => candidate.group === verified.group.group);
      const requiresClear = current?.fenced === true;
      const fenceCleared =
        requiresClear && holds.allClear?.(verified.group.group) === true
          ? owner.clearFence(verified.group.group)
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
          verification: {
            idleReads: verified.idleReads,
            engineGeneration: verified.evidence,
          },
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
        verification: {
          idleReads: verified.idleReads,
          engineGeneration: verified.evidence,
        },
      };
    },

    async verify(input) {
      const verified = await verifyWorkload(input).catch(() =>
        refusal(input.workload, "verification_failed", "verification failed"),
      );
      if ("outcome" in verified) return false;
      return owner.clearFence(verified.group.group);
    },

    handleFenced(groupName, workload) {
      if (workload === undefined) {
        automaticBlocked.add(groupName);
        return;
      }
      if (automaticBlocked.has(groupName)) return;
      const group = owner.recoverySnapshot().find((candidate) => candidate.group === groupName);
      const config = group?.autoUnfence;
      if (group?.fenced !== true || config === undefined) return;
      let workloads = automaticWorkloads.get(groupName);
      if (workloads === undefined) {
        workloads = new Set<string>();
        automaticWorkloads.set(groupName, workloads);
      }
      workloads.add(workload);
      automaticVersions.set(groupName, (automaticVersions.get(groupName) ?? 0) + 1);
      if (automatic.has(groupName)) return;
      automatic.add(groupName);
      void (async () => {
        try {
          for (;;) {
            const current = owner
              .recoverySnapshot()
              .find((candidate) => candidate.group === groupName);
            if (
              current?.fenced !== true ||
              current.stopping === true ||
              automaticBlocked.has(groupName)
            )
              break;
            // Another in-flight failure can implicate a workload while these reads are awaited.
            const version = automaticVersions.get(groupName) ?? 0;
            let verifiedAll = true;
            let unrecoverable = false;
            for (const fencedWorkload of [...(automaticWorkloads.get(groupName) ?? [])]) {
              const verified = await verifyWorkload({
                workload: fencedWorkload,
                idleReads: config.idleReads,
                intervalMs: config.intervalMs,
              }).catch(() => refusal(fencedWorkload, "verification_failed", "verification failed"));
              if ("outcome" in verified) {
                verifiedAll = false;
                unrecoverable = verified.refusal?.reason === "idle_unverifiable";
                break;
              }
            }
            if (unrecoverable) break;
            if (
              verifiedAll &&
              (automaticVersions.get(groupName) ?? 0) === version &&
              owner.clearFence(groupName)
            )
              break;
            await sleep(config.intervalMs);
          }
        } finally {
          automatic.delete(groupName);
          automaticWorkloads.delete(groupName);
          automaticVersions.delete(groupName);
        }
      })();
    },
  };
  return api;
}
