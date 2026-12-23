/**
 * #284 (DF-11): dry-run-by-default residency profile-switch mutation.
 *
 * `applyResidencyProfile` is the pure plan-execution core reached through the
 * router procedure, the CLI verb and the MCP tool. A dry run builds a report
 * from the plan alone and never opens the operation store; a wet run claims
 * the node-local operation fence, records the switch under model
 * `profile-switch:<node>` and runs the fenced executor. The wet run passes the
 * plan's resolved node budget (`plan.budgetGiB`, from the router's
 * `residencyPlanFor`) into the store so the reservation is budget-admitted; an
 * unknown budget keeps the pre-#276 behaviour and logs once to `args.log`. A
 * foreign fence, or any fence with a nonterminal `profile-switch:<node>` row,
 * is never claimed over. Fence and reservation are recorded in one IMMEDIATE
 * transaction before the executor can run steps. The wet run also passes
 * `operation.lifecycle` (the operation store plus a `groupOf` that reads the
 * `llamactl.io/residency-group` manifest label, falling back to the catalog
 * `residencyGroup` of the resolved target rel or the first hosted rel through
 * a canonical-first, then raw, `catalogResidencyGroupOf` lookup (#517), so the
 * executor agrees with the planner) into the executor, so each stop
 * and start drives its `residency_states` row, a corroborated exclusive-group
 * occupant refuses the start, and a stale same-group occupant is reconciled only
 * when it is a `ready` row that `args.isProvenDown` proves down.
 *
 * `applyResidencyProfile` is wired (router procedure, CLI verb, MCP tool).
 * `cancelResidencyProfileOperation` aborts a switch this process owns at its
 * next step boundary; the abort is observed only at a boundary, so the switch
 * is recorded as `cancelled` only when it reaches one (a step already running
 * completes and can still succeed). The cancel is process-local: it reaches
 * only switches whose AbortController is registered in this serving process.
 * `previewCancelResidencyProfileOperation` is its read-only twin: the same
 * checks in the same order, `would-request-cancel` in place of the abort, and
 * it never reads or calls the in-flight controller.
 */
import type { ResidencyLeases } from "@llamactl/core/residency/leases";
import type { OkPlan } from "@llamactl/core/residency/planner";

import { server as serverMod } from "@llamactl/core";
import { omitUndefined } from "@llamactl/core/object";
import { randomUUID } from "node:crypto";

import type { ResidencyPlan } from "./procedures.js";

import { existsSync } from "../safe-fs.js";
import { startModelHost, stopModelHost } from "../server/modelhost.js";
import { ModelRunSchema, type ModelRunStatus } from "../workload/schema.js";
import {
  listWorkloadNames,
  loadWorkloadByName,
  loadWorkloadByNameAny,
  saveWorkload,
  withWorkloadsMutex,
} from "../workload/store.js";
import { catalogResidencyGroupOf, residencyGroupLabelOf } from "./coordinator.js";
import {
  ManagedApplyBudgetUnavailableError,
  type ManagedLaunchAdmission,
} from "./managed-launch-admission.js";
import {
  managedProfileTargetState,
  withManagedProfilePermit,
} from "./managed-profile-selection.js";
import { isProfileDesiredCurrent, type ProfileDesiredSnapshot } from "./profile-desired.js";
import { profileOwnerIncarnation, RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "./profile-owner.js";
import {
  executeProfileSwitch,
  type ProfileSwitchExecutionReport,
  type ProfileSwitchExecutionStep,
  type ProfileSwitchExecutorDeps,
  profileSwitchOperationKey,
  profileSwitchOperationRefusal,
  profileSwitchReservationGiB,
  type ProfileSwitchStepOutcome,
} from "./profile-transition.js";
import { reopenWorkloadAfterLoad } from "./stop-fence.js";
import {
  type BeginOperationResult,
  openResidencyOperationStore,
  type ResidencyLifecycleStore,
  type ResidencyOperationOutcome,
  type ResidencyOperationRecord,
  type ResidencyOperationStore,
} from "./store.js";

// The one owner identity every operation-fence claim on the node-local store
// uses (only the incarnation differs). #279 DF-06 agent-boot recovery claims
// with it too, so a recovery claim never turns later apply-profile calls into
// a foreign-owner Busy.
export { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "./profile-owner.js";
const RESIDENCY_APPLY_PROFILE_DESIRED_REVISION = 0;

// Per-process registry (#693) of the AbortController behind each in-flight wet
// profile switch, keyed by the operationId recorded in the node-local store.
// `cancelResidencyProfileOperation` aborts through it; the entry is removed in
// the switch's finally. It is process-local: a switch begun by another serving
// process shares the store but not this map.
const inFlightSwitchControllers = new Map<string, AbortController>();

export function __residencyInFlightSwitchIdsForTests(): string[] {
  return [...inFlightSwitchControllers.keys()];
}

export type FenceIdentity = { ownerId: string; incarnation: string };

export type ResidencyApplyProfileStep = {
  action: string;
  workload: string;
  status: string;
  detail?: string;
};

export type ResidencyApplyProfileBusy = {
  reason: string;
  node: string;
  operationId: string;
  detail: string;
};

export type ResidencyApplyProfileRefusal = {
  reason: string;
  detail: string;
  retryAfterMs?: number;
  workloads?: string[];
};

export type ResidencyApplyProfileResult = {
  ok: boolean;
  outcome: ProfileSwitchExecutionReport["outcome"];
  dryRun: boolean;
  node: string | null;
  from: string | null;
  to: string | null;
  steps: ResidencyApplyProfileStep[];
  deferred: string[];
  busy?: ResidencyApplyProfileBusy;
  refusal?: ResidencyApplyProfileRefusal;
  operationId?: string | null;
  inFlightOperationId?: string | null;
  controllerPid?: number;
  // Part of #519: copied from the plan when a NodeRun's knobs are mis-scoped; omitted otherwise
  knobScopeWarnings?: string[];
  // Part of #519: copied from the plan when its noderun budget makes safetyMarginRatio inert; omitted otherwise
  inertKnobWarnings?: string[];
};

export type ResidencyCancelOperationOutcome =
  | "cancel-requested"
  | "not-found"
  | "already-terminal"
  | "not-owned-by-this-process";

export type ResidencyCancelOperationResult = {
  ok: boolean;
  outcome: ResidencyCancelOperationOutcome;
  operationId: string;
  detail: string;
  recordedOutcome?: ResidencyOperationOutcome | null;
};

export interface ProfileExecutionGuard {
  claimBeforeMs?: number;
  signal: AbortSignal;
  check: () => string | undefined;
  trackActuator: (actuator: Promise<ProfileSwitchStepOutcome>) => void;
}

export type ResidencyCancelOperationPreviewOutcome =
  | "would-request-cancel"
  | "not-found"
  | "already-terminal"
  | "not-owned-by-this-process";

export type ResidencyCancelOperationPreviewResult = {
  ok: boolean;
  dryRun: true;
  outcome: ResidencyCancelOperationPreviewOutcome;
  operationId: string;
  detail: string;
  recordedOutcome?: ResidencyOperationOutcome | null;
};

// The refusal builders below carry their exact outcome literal (intersected
// with the unchanged wire type) so `asCancelPreview` can reuse their wording
// verbatim for a preview without a cast.
type CancelRefusal<O extends Exclude<ResidencyCancelOperationOutcome, "cancel-requested">> =
  ResidencyCancelOperationResult & { outcome: O };

export type ApplyResidencyProfileArgs = {
  plan: ResidencyPlan;
  desired?: ProfileDesiredSnapshot;
  dryRun: boolean;
  storePath: string;
  workloadsDir: string;
  registry: ResidencyLeases | null;
  fenceIdentity?: FenceIdentity;
  node?: string | null;
  to?: string | null;
  from?: string | null;
  applyModelRun?: (manifest: unknown, signal?: AbortSignal) => Promise<unknown>;
  managedLaunchAdmission?: ManagedLaunchAdmission;
  expectedManagedProfileOperationId?: string | null;
  guard?: ProfileExecutionGuard;
  // sink for a missing node budget and heartbeat failures; default stderr
  log?: (line: string) => void;
  // proven-down proof for the switch's uncorroborated exclusive-group peers
  // (the router wires `directWorkloadProvenDown`); absent, the executor keeps
  // its pre-existing reconcile-all behaviour
  isProvenDown?: (model: string) => boolean;
};

let stepsSeam: ProfileSwitchExecutorDeps | null = null;

export function __setResidencyApplyProfileStepsForTests(
  steps: ProfileSwitchExecutorDeps | null,
): void {
  stepsSeam = steps;
}

export function resolveResidencyApplyProfileSteps(
  factory: () => ProfileSwitchExecutorDeps,
): ProfileSwitchExecutorDeps {
  return stepsSeam ?? factory();
}

export function residencyApplyProfileRefusal(input: {
  reason: string;
  detail: string;
  node: string;
  to: string;
  from: string | null;
  controllerPid?: number;
  dryRun?: boolean;
}): ResidencyApplyProfileResult {
  return {
    ok: false,
    dryRun: input.dryRun ?? false,
    outcome: "refused",
    node: input.node,
    from: input.from,
    to: input.to,
    steps: [],
    deferred: [],
    refusal: { reason: input.reason, detail: input.detail },
    ...(input.controllerPid === undefined ? {} : { controllerPid: input.controllerPid }),
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function defaultFenceIdentity(): FenceIdentity {
  return { ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER, incarnation: profileOwnerIncarnation() };
}

/**
 * A workload the profile switch stopped is recorded the way `workload/apply.ts`
 * records a stopped/disabled ModelRun: an `Applied`/`True` condition (the
 * stop was applied), never `Ready`/`True` — a stopped server is not ready.
 */
function stoppedStatus(iso: string): ModelRunStatus {
  return {
    phase: "Stopped",
    serverPid: null,
    endpoint: null,
    lastTransitionTime: iso,
    conditions: [
      {
        type: "Applied",
        status: "True",
        reason: "ResidencyProfileSwitch",
        lastTransitionTime: iso,
      },
    ],
  };
}

async function stopWorkload(
  workloadsDir: string,
  workload: string,
  managed?: ManagedLaunchAdmission,
  signal?: AbortSignal,
): Promise<ProfileSwitchStepOutcome> {
  const manifest = loadWorkloadByNameAny(workload, workloadsDir);
  const release = managed?.prepareStopRelease?.(workload, manifest.kind);
  const withOwnership = managed?.runOwnedLifecycle;
  if (managed !== undefined && (release === undefined || withOwnership === undefined)) {
    return { ok: false, detail: `managed stop cannot prove the claim for ${workload}` };
  }
  if (manifest.kind === "ModelHost") {
    return await stopProfileHost(workload, withOwnership, release, signal);
  }
  const stop = (): ReturnType<typeof serverMod.stopServer> =>
    serverMod.stopServer({
      key: { name: workload },
      ...(release === undefined
        ? {}
        : { identity: { verifyGeneration: release.verifyGeneration } }),
    });
  const result = await (withOwnership === undefined ? stop() : withOwnership(stop));
  if (!result.stopped) {
    return { ok: false, detail: `stop did not confirm process removal for ${workload}` };
  }
  if (release !== undefined && !claimReleased(result.pid, release)) {
    return unverifiedCapacity(workload);
  }
  const iso = new Date().toISOString();
  await withWorkloadsMutex(workloadsDir, () => {
    const fresh = loadWorkloadByName(workload, workloadsDir);
    saveWorkload({ ...fresh, status: stoppedStatus(iso) }, workloadsDir);
    return Promise.resolve();
  });
  reopenWorkloadAfterLoad(workload, true);
  return { ok: true };
}

async function stopProfileHost(
  workload: string,
  withOwnership: ManagedLaunchAdmission["runOwnedLifecycle"],
  release: ProfileStopProof | undefined,
  signal: AbortSignal | undefined,
): Promise<ProfileSwitchStepOutcome> {
  const stop = (): ReturnType<typeof stopModelHost> =>
    stopModelHost({
      key: { name: workload },
      ...(release === undefined
        ? {}
        : {
            identity: { verifyGeneration: release.verifyGeneration },
            ...omitUndefined({ signal }),
          }),
    });
  const stopped = await (withOwnership === undefined ? stop() : withOwnership(stop));
  if (!stopped.ok) return { ok: false, detail: stopped.error ?? "modelHost stop failed" };
  if (release !== undefined && !claimReleased(stopped.pid, release)) {
    return unverifiedCapacity(workload);
  }
  return { ok: true };
}

type ProfileStopProof = NonNullable<
  ReturnType<NonNullable<ManagedLaunchAdmission["prepareStopRelease"]>>
>;

function claimReleased(pid: number | null, release: ProfileStopProof): boolean {
  return pid !== null && release.release(pid).kind === "released";
}

function unverifiedCapacity(workload: string): ProfileSwitchStepOutcome {
  return { ok: false, detail: `managed stop could not verify capacity release for ${workload}` };
}

function applyOutcomeDetail(applied: Record<string, unknown>): string {
  const error = applied["error"];
  return typeof error === "string" ? error : "apply failed";
}

function persistApplyStatus(workloadsDir: string, applied: Record<string, unknown>): void {
  const result = applied["result"];
  const statusSection = isRecord(result) ? result["statusSection"] : undefined;
  const source = applied["manifest"];
  if (applied["kind"] !== "ModelRun" || statusSection === undefined || !isRecord(source)) {
    return;
  }
  const validated = ModelRunSchema.parse({ ...source, status: statusSection });
  saveWorkload(validated, workloadsDir);
}

async function startWorkload(
  workloadsDir: string,
  workload: string,
  opts: ProfileWorkloadSteps,
  signal?: AbortSignal,
): Promise<ProfileSwitchStepOutcome> {
  if (!listWorkloadNames(workloadsDir).includes(workload)) {
    return { ok: false, detail: `unknown workload ${workload}` };
  }
  const manifest = loadWorkloadByNameAny(workload, workloadsDir);
  if (!manifest.spec.enabled) return { ok: false, detail: `workload ${workload} is disabled` };
  if (manifest.kind === "ModelHost" && opts.managedLaunchAdmission === undefined) {
    const started = await startModelHost({ key: { name: workload } });
    return started.ok
      ? { ok: true }
      : { ok: false, detail: started.error ?? "modelHost start failed" };
  }
  let applied: unknown;
  try {
    applied = await opts.applyModelRun(manifest, signal);
  } catch (error: unknown) {
    if (error instanceof ManagedApplyBudgetUnavailableError) {
      return { ok: false, detail: error.message, unstarted: true };
    }
    throw error;
  }
  if (!isRecord(applied)) {
    return { ok: false, detail: "apply returned a non-object result" };
  }
  if (applied["ok"] !== true) {
    return { ok: false, detail: applyOutcomeDetail(applied) };
  }
  await withWorkloadsMutex(workloadsDir, () => {
    persistApplyStatus(workloadsDir, applied);
    return Promise.resolve();
  });
  reopenWorkloadAfterLoad(workload, true);
  return { ok: true };
}

type ProfileWorkloadSteps = {
  workloadsDir: string;
  applyModelRun: NonNullable<ApplyResidencyProfileArgs["applyModelRun"]>;
  managedLaunchAdmission?: ManagedLaunchAdmission;
};

export function defaultResidencyApplyProfileSteps(
  opts: ProfileWorkloadSteps,
): ProfileSwitchExecutorDeps {
  return {
    stop: (workload, ctx) =>
      stopWorkload(opts.workloadsDir, workload, opts.managedLaunchAdmission, ctx?.signal),
    start: (workload, ctx) => startWorkload(opts.workloadsDir, workload, opts, ctx?.signal),
  };
}

function mapStep(step: ProfileSwitchExecutionStep): ResidencyApplyProfileStep {
  return {
    action: step.action,
    workload: step.workload,
    status: step.status,
    ...(step.detail === undefined ? {} : { detail: step.detail }),
  };
}

function mapReport(report: ProfileSwitchExecutionReport): ResidencyApplyProfileResult {
  const refusal =
    report.refusal ??
    (report.busy === undefined
      ? undefined
      : { reason: report.busy.reason, detail: report.busy.detail });
  return {
    ok: report.ok,
    dryRun: report.dryRun,
    outcome: report.outcome,
    node: report.node,
    from: report.from,
    to: report.to,
    steps: report.steps.map((step) => mapStep(step)),
    deferred: [...report.deferred],
    ...(report.busy === undefined
      ? {}
      : {
          busy: {
            reason: report.busy.reason,
            node: report.busy.node,
            operationId: report.busy.operationId,
            detail: report.busy.detail,
          },
        }),
    ...(refusal === undefined ? {} : { refusal }),
    ...(report.operation === undefined ? {} : { operationId: report.operation.id }),
  };
}

function plannerRefusal(
  plan: Extract<ResidencyPlan, { ok: false }>,
  args: ApplyResidencyProfileArgs,
): ResidencyApplyProfileResult {
  const inFlight = plan.inFlightOperationId;
  return {
    ok: false,
    dryRun: args.dryRun,
    outcome: "refused",
    node: args.node ?? null,
    from: args.from ?? null,
    to: args.to ?? null,
    steps: [],
    deferred: [],
    refusal: {
      reason: plan.reason,
      detail: plan.detail,
      ...(typeof plan.retryAfterMs === "number" && Number.isFinite(plan.retryAfterMs)
        ? { retryAfterMs: plan.retryAfterMs }
        : {}),
      ...(plan.workloads.length > 0 ? { workloads: [...plan.workloads] } : {}),
    },
    ...(inFlight === null || inFlight === undefined ? {} : { inFlightOperationId: inFlight }),
  };
}

function nonterminalSwitchId(store: ResidencyOperationStore, node: string): string | null {
  const key = profileSwitchOperationKey(node);
  return store.listNonterminal().find((record) => record.model === key)?.operationId ?? null;
}

function inFlightBusy(plan: OkPlan, operationId: string): ResidencyApplyProfileResult {
  const detail = `profile switch already in flight on node ${plan.node}: operation ${operationId}`;
  return {
    ok: false,
    dryRun: false,
    outcome: "busy",
    node: plan.node,
    from: plan.from,
    to: plan.to,
    steps: [],
    deferred: [],
    busy: { reason: "Busy", node: plan.node, operationId, detail },
    refusal: { reason: "Busy", detail },
  };
}

async function runWetNoop(
  plan: OkPlan,
  steps: ProfileSwitchExecutorDeps,
  store: ResidencyOperationStore,
  identity: FenceIdentity,
): Promise<ResidencyApplyProfileResult> {
  const inFlight = nonterminalSwitchId(store, plan.node);
  if (inFlight !== null) {
    return inFlightBusy(plan, inFlight);
  }
  const current = store.currentFence();
  if (current !== null && current.ownerId !== identity.ownerId) {
    return inFlightBusy(plan, "unknown");
  }
  return mapReport(await executeProfileSwitch(plan, steps, { dryRun: false }));
}

function refusedProfileReservation(
  plan: OkPlan,
  registry: ResidencyLeases | null,
  refusal: Extract<ReturnType<ResidencyOperationStore["claimAndBeginOperation"]>, { ok: false }>,
): ResidencyApplyProfileResult {
  if (refusal.reason === "reservation-deadline-exceeded") {
    return residencyApplyProfileRefusal({
      node: plan.node,
      from: plan.from,
      to: plan.to,
      reason: "ReservationDeadlineExceeded",
      detail: "the switch cutoff elapsed before the durable claim",
    });
  }
  if (refusal.reason === "profile-selection-changed") {
    return residencyApplyProfileRefusal({
      node: plan.node,
      from: plan.from,
      to: plan.to,
      reason: "ProfileSelectionChanged",
      detail: "the owner committed a different selection after planning; replan the switch",
    });
  }
  return refusal.reason === "busy"
    ? inFlightBusy(plan, refusal.operationId ?? "unknown")
    : mapReport(profileSwitchOperationRefusal(plan, registry, refusal.reason));
}

async function runWet(
  plan: OkPlan,
  steps: ProfileSwitchExecutorDeps,
  args: ApplyResidencyProfileArgs,
): Promise<ResidencyApplyProfileResult> {
  const store = openResidencyOperationStore({
    path: args.storePath,
    requireExisting: args.managedLaunchAdmission !== undefined,
  });
  try {
    const identity = args.fenceIdentity ?? defaultFenceIdentity();
    const managed = args.managedLaunchAdmission !== undefined;
    if (plan.noop && !managed) {
      return await runWetNoop(plan, steps, store, identity);
    }

    const budgetGiB = plan.budgetGiB;
    const nodeBudgetGiB =
      budgetGiB !== null && Number.isFinite(budgetGiB) && budgetGiB >= 0 ? budgetGiB : undefined;
    const reservationGiB = profileSwitchReservationGiB(plan);
    let begun: ReturnType<ResidencyOperationStore["claimAndBeginOperation"]>;
    try {
      begun = store.claimAndBeginOperation(identity, {
        operationId: randomUUID(),
        model: profileSwitchOperationKey(plan.node),
        targetState: profileTargetState(plan.to, managed),
        desiredRevision: RESIDENCY_APPLY_PROFILE_DESIRED_REVISION,
        reservationGiB,
        nowMs: Date.now(),
        ...(nodeBudgetGiB === undefined ? {} : { nodeBudgetGiB }),
        expectedManagedProfileOperationId: args.expectedManagedProfileOperationId,
        ...(args.guard?.claimBeforeMs === undefined
          ? {}
          : { claimBeforeMs: args.guard.claimBeforeMs }),
      });
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      return mapReport(profileSwitchOperationRefusal(plan, args.registry, detail));
    }
    if (!begun.ok) return refusedProfileReservation(plan, args.registry, begun);
    if (nodeBudgetGiB === undefined) {
      logUnbudgetedSwitch(args, plan.node, reservationGiB);
    }
    return await runFencedSwitch(plan, steps, args, store, begun);
  } finally {
    store.close();
  }
}

function profileTargetState(profile: string, managed: boolean): string {
  return managed ? managedProfileTargetState(profile) : `profile:${profile}`;
}

function logUnbudgetedSwitch(
  args: ApplyResidencyProfileArgs,
  node: string,
  reservationGiB: number,
): void {
  try {
    applyProfileLog(args)(
      `[residency] profile-switch node budget unknown on node ${node}; reservation of ${String(reservationGiB)} GiB recorded without a budget check\n`,
    );
  } catch {
    // A diagnostic sink cannot strand the already reserved operation.
  }
}

function defaultApplyProfileLog(line: string): void {
  process.stderr.write(line);
}

// The executor must fence and record the same group the planner selected.
function residencyGroupOf(workloadsDir: string, workload: string): string | undefined {
  try {
    const manifest = loadWorkloadByNameAny(workload, workloadsDir);
    return (
      residencyGroupLabelOf(manifest.metadata.labels) ??
      catalogResidencyGroupOf(
        manifest.kind === "ModelHost"
          ? { kind: "ModelHost", manifest }
          : { kind: "ModelRun", manifest },
      )
    );
  } catch {
    return undefined;
  }
}

function applyProfileLog(args: ApplyResidencyProfileArgs): (line: string) => void {
  return args.log ?? defaultApplyProfileLog;
}

function commitProfileDispatch(
  store: ResidencyOperationStore,
  pending: Extract<BeginOperationResult, { ok: true }>,
): Extract<BeginOperationResult, { ok: true }> | { ok: false; reason: string } {
  if (!pending.created) return pending;
  const { operationId, fenceToken, version } = pending.record;
  const nowMs = Date.now();
  const input = { operationId, fenceToken, expectedVersion: version, nowMs };
  let reason: string;
  try {
    const result = store.commitReservation(input);
    if (result.ok) {
      return {
        ...pending,
        record: { ...pending.record, phase: "committed", version: version + 1, updatedAtMs: nowMs },
      };
    }
    reason = result.reason;
  } catch (error: unknown) {
    reason = error instanceof Error ? error.message : String(error);
  }
  try {
    store.finishOperation({ ...input, outcome: "failed", detail: reason });
  } catch {
    // An unsuccessful cleanup leaves the original phase and fence for recovery.
  }
  return { ok: false, reason };
}

function checkDesiredProfile(plan: OkPlan, args: ApplyResidencyProfileArgs): string | null {
  const desired = args.desired;
  if (desired === undefined) return null;
  return desired.node === plan.node &&
    isProfileDesiredCurrent(desired, args.workloadsDir, args.managedLaunchAdmission?.ownsNode)
    ? null
    : "desired inputs changed since profile planning; replan the switch";
}

function finishManagedNoop(
  plan: OkPlan,
  steps: ProfileSwitchExecutorDeps,
  args: ApplyResidencyProfileArgs,
  store: ResidencyOperationStore,
  record: ResidencyOperationRecord,
): ResidencyApplyProfileResult {
  const refusal = checkDesiredProfile(plan, args) ?? steps.beforeTeardown?.();
  const released = store.finishOperation({
    operationId: record.operationId,
    fenceToken: record.fenceToken,
    expectedVersion: record.version,
    nowMs: Date.now(),
    outcome: refusal === undefined ? "succeeded" : "failed",
    ...(refusal === undefined ? {} : { detail: refusal }),
  });
  if (refusal !== undefined || !released.ok) {
    return residencyApplyProfileRefusal({
      node: plan.node,
      from: plan.from,
      to: plan.to,
      reason: "ManagedProfileUnverified",
      detail: refusal ?? (released.ok ? "unable to publish profile" : released.reason),
    });
  }
  return {
    ok: true,
    dryRun: false,
    outcome: "noop",
    node: plan.node,
    from: plan.from,
    to: plan.to,
    steps: [],
    deferred: [],
    operationId: record.operationId,
  };
}

async function runFencedSwitch(
  plan: OkPlan,
  steps: ProfileSwitchExecutorDeps,
  args: ApplyResidencyProfileArgs,
  store: ResidencyOperationStore & ResidencyLifecycleStore,
  pending: Extract<BeginOperationResult, { ok: true }>,
): Promise<ResidencyApplyProfileResult> {
  const begun = commitProfileDispatch(store, pending);
  if (!begun.ok) return mapReport(profileSwitchOperationRefusal(plan, args.registry, begun.reason));
  const { operationId, fenceToken, desiredRevision } = begun.record;
  const managed = args.managedLaunchAdmission !== undefined;
  if (managed && plan.noop) return finishManagedNoop(plan, steps, args, store, begun.record);
  const controller = new AbortController();
  const log = applyProfileLog(args);
  inFlightSwitchControllers.set(operationId, controller);
  try {
    const execute = (): Promise<ProfileSwitchExecutionReport> =>
      executeProfileSwitch(plan, steps, {
        dryRun: false,
        registry: args.registry,
        signal:
          args.guard === undefined
            ? controller.signal
            : AbortSignal.any([controller.signal, args.guard.signal]),
        enforcePlanDeadline: managed,
        operation: {
          store,
          fenceToken,
          operationId,
          desiredRevision,
          begun,
          managed,
          log,
          ...(args.desired === undefined && args.guard === undefined
            ? {}
            : { checkDesired: () => args.guard?.check() ?? checkDesiredProfile(plan, args) }),
          ...(args.guard === undefined
            ? {}
            : {
                checkBeforePublish: args.guard.check,
                trackActuator: args.guard.trackActuator,
              }),
          lifecycle: {
            store,
            groupOf: (workload) => residencyGroupOf(args.workloadsDir, workload),
            ...(args.isProvenDown === undefined ? {} : { isProvenDown: args.isProvenDown }),
          },
        },
      });
    const report = await (managed
      ? withManagedProfilePermit(
          { operationId, fenceToken, awaitPhysicalRelease: plan.victims.length > 0 },
          execute,
          args.guard?.check,
        )
      : execute());
    const result = mapReport(report);
    return managed && report.ok && report.operation?.recorded !== true
      ? {
          ...result,
          ok: false,
          outcome: "failed",
          refusal: {
            reason: "ManagedProfileUnverified",
            detail: report.operation?.recordFailure ?? "unable to publish profile",
          },
        }
      : result;
  } finally {
    inFlightSwitchControllers.delete(operationId);
  }
}

function unavailableApplyModelRun(): Promise<unknown> {
  throw new Error("applyModelRun is required for a wet profile switch");
}

function artifactPrefetchTarget(
  workloadsDir: string,
  replacements: readonly string[],
): string | undefined {
  return replacements.find((workload) => {
    try {
      const manifest = loadWorkloadByNameAny(workload, workloadsDir);
      return manifest.kind === "ModelHost" && manifest.spec.artifactPrefetch !== undefined;
    } catch {
      return false;
    }
  });
}

function withKnobWarnings(
  result: ResidencyApplyProfileResult,
  knobScopeWarnings: readonly string[] | undefined,
  inertKnobWarnings: readonly string[] | undefined,
): ResidencyApplyProfileResult {
  const hasKnobScopeWarnings = knobScopeWarnings !== undefined && knobScopeWarnings.length > 0;
  const hasInertKnobWarnings = inertKnobWarnings !== undefined && inertKnobWarnings.length > 0;
  if (!hasKnobScopeWarnings && !hasInertKnobWarnings) {
    return result;
  }
  return {
    ...result,
    ...(hasKnobScopeWarnings ? { knobScopeWarnings: [...knobScopeWarnings] } : {}),
    ...(hasInertKnobWarnings ? { inertKnobWarnings: [...inertKnobWarnings] } : {}),
  };
}

export async function applyResidencyProfile(
  args: ApplyResidencyProfileArgs,
): Promise<ResidencyApplyProfileResult> {
  if (!args.plan.ok) {
    return withKnobWarnings(
      plannerRefusal(args.plan, args),
      args.plan.knobScopeWarnings,
      args.plan.inertKnobWarnings,
    );
  }
  const plan = args.plan;
  const steps = resolveResidencyApplyProfileSteps(() =>
    defaultResidencyApplyProfileSteps({
      workloadsDir: args.workloadsDir,
      applyModelRun: args.applyModelRun ?? unavailableApplyModelRun,
      ...(args.managedLaunchAdmission === undefined
        ? {}
        : { managedLaunchAdmission: args.managedLaunchAdmission }),
    }),
  );
  if (args.dryRun) {
    return withKnobWarnings(
      mapReport(await executeProfileSwitch(plan, steps, { dryRun: true, registry: args.registry })),
      plan.knobScopeWarnings,
      plan.inertKnobWarnings,
    );
  }
  const prefetchRefusal = (): string | undefined => {
    const target = artifactPrefetchTarget(args.workloadsDir, plan.replacements);
    return target === undefined
      ? undefined
      : `ModelHost ${target} requires direct activation for artifact prefetch`;
  };
  const unsupported = prefetchRefusal();
  if (unsupported !== undefined) {
    return withKnobWarnings(
      residencyApplyProfileRefusal({
        reason: "ArtifactPrefetchRequiresDirectStart",
        detail: unsupported,
        node: plan.node,
        to: plan.to,
        from: plan.from,
      }),
      plan.knobScopeWarnings,
      plan.inertKnobWarnings,
    );
  }
  const stale = checkDesiredProfile(plan, args);
  if (stale !== null) {
    return withKnobWarnings(
      residencyApplyProfileRefusal({
        node: plan.node,
        to: plan.to,
        from: plan.from,
        reason: "DesiredStateChanged",
        detail: stale,
      }),
      plan.knobScopeWarnings,
      plan.inertKnobWarnings,
    );
  }
  const managed = args.managedLaunchAdmission;
  if (managed !== undefined) {
    const preflight = (): string | undefined => {
      const lost = args.guard?.check();
      if (lost !== undefined) return lost;
      if (args.registry === null) return "managed profiles require a target lease registry";
      if (managed.preflightProfile === undefined) return "managed profile preflight is unavailable";
      return prefetchRefusal() ?? managed.preflightProfile(plan);
    };
    const refusal = preflight();
    if (refusal !== undefined) {
      return withKnobWarnings(
        residencyApplyProfileRefusal({
          reason: "ManagedProfilePreflight",
          detail: refusal,
          node: plan.node,
          from: plan.from,
          to: plan.to,
        }),
        plan.knobScopeWarnings,
        plan.inertKnobWarnings,
      );
    }
    return withKnobWarnings(
      await runWet(plan, { ...steps, beforeTeardown: preflight }, args),
      plan.knobScopeWarnings,
      plan.inertKnobWarnings,
    );
  }
  return withKnobWarnings(
    await runWet(
      plan,
      {
        ...steps,
        beforeTeardown: () => prefetchRefusal() ?? steps.beforeTeardown?.(),
      },
      args,
    ),
    plan.knobScopeWarnings,
    plan.inertKnobWarnings,
  );
}

type CancelStoreLookup = { absent: boolean; record: ResidencyOperationRecord | null };

function readCancelStoreRecord(storePath: string, operationId: string): CancelStoreLookup {
  if (!existsSync(storePath)) {
    return { absent: true, record: null };
  }
  const store = openResidencyOperationStore({ path: storePath });
  try {
    return { absent: false, record: store.getOperation(operationId) };
  } finally {
    store.close();
  }
}

function alreadyTerminalResult(
  operationId: string,
  record: ResidencyOperationRecord,
): CancelRefusal<"already-terminal"> {
  return {
    ok: false,
    outcome: "already-terminal",
    operationId,
    ...(record.outcome === null ? {} : { recordedOutcome: record.outcome }),
    detail: `operation ${operationId} is already terminal (outcome ${record.outcome ?? "unknown"})`,
  };
}

function cancelRequestedResult(operationId: string): ResidencyCancelOperationResult {
  return {
    ok: true,
    outcome: "cancel-requested",
    operationId,
    detail: `abort delivered to profile switch ${operationId}; it stops before its next step boundary (a step already running completes). The recorded outcome is on the operation: see residency status or the apply-profile result`,
  };
}

function notFoundResult(operationId: string): CancelRefusal<"not-found"> {
  return {
    ok: false,
    outcome: "not-found",
    operationId,
    detail: `no residency operation ${operationId} in the node-local store`,
  };
}

function notOwnedResult(operationId: string): CancelRefusal<"not-owned-by-this-process"> {
  return {
    ok: false,
    outcome: "not-owned-by-this-process",
    operationId,
    detail: `operation ${operationId} is in flight but not owned by this serving process; cancel reaches only profile switches running in the process that serves this request (an agent serve process or one MCP server), so a switch run in-process by another CLI invocation cannot be cancelled here`,
  };
}

export function cancelResidencyProfileOperation(args: {
  operationId: string;
  storePath: string;
}): ResidencyCancelOperationResult {
  const { operationId, storePath } = args;
  const lookup = readCancelStoreRecord(storePath, operationId);
  if (lookup.record !== null && lookup.record.phase === "terminal") {
    return alreadyTerminalResult(operationId, lookup.record);
  }
  const controller = inFlightSwitchControllers.get(operationId);
  if (controller !== undefined) {
    controller.abort();
    return cancelRequestedResult(operationId);
  }
  if (lookup.absent || lookup.record === null) {
    return notFoundResult(operationId);
  }
  return notOwnedResult(operationId);
}

function asCancelPreview<O extends Exclude<ResidencyCancelOperationOutcome, "cancel-requested">>(
  result: CancelRefusal<O>,
): ResidencyCancelOperationPreviewResult {
  return { ...result, dryRun: true };
}

/** Reports what `cancelResidencyProfileOperation` would answer, running the
 * same checks in the same order without touching the store's authority or the
 * in-flight controller: a preview never aborts, never creates the store and
 * stays process-local like the real cancel. */
export function previewCancelResidencyProfileOperation(args: {
  operationId: string;
  storePath: string;
}): ResidencyCancelOperationPreviewResult {
  const { operationId, storePath } = args;
  const lookup = readCancelStoreRecord(storePath, operationId);
  if (lookup.record !== null && lookup.record.phase === "terminal") {
    return asCancelPreview(alreadyTerminalResult(operationId, lookup.record));
  }
  if (inFlightSwitchControllers.has(operationId)) {
    return {
      ok: true,
      dryRun: true,
      outcome: "would-request-cancel",
      operationId,
      detail: `operation ${operationId} is in flight in this serving process; cancel-operation --yes would deliver the abort and the switch would stop before its next step boundary (a step already running completes); nothing was aborted`,
    };
  }
  if (lookup.absent || lookup.record === null) {
    return asCancelPreview(notFoundResult(operationId));
  }
  return asCancelPreview(notOwnedResult(operationId));
}
