import type {
  DarwinAvailabilityBreakdown,
  DarwinAvailabilityMode,
  ManagedCapacitySample,
} from "@llamactl/core/resources/managed-capacity";

import { server } from "@llamactl/core";
import {
  hasLeadingLlamacppIdleSleepOverride,
  hasUnmanagedLlamacppIdleSleep,
} from "@llamactl/core/engines";
import {
  modelhostPidFile,
  modelhostStartingFile,
  readModelHostStarting,
  readModelHostState,
} from "@llamactl/core/engines/state";
import { resolveEnv } from "@llamactl/core/env";
import {
  capacityBudgetGiB,
  evaluateManagedAdmission,
  type ManagedAdmissionClaim,
  type ManagedWorkloadKind,
  MEMORY_BUDGET_HEADROOM_RATIO,
} from "@llamactl/core/residency/admission";
import { withManagedRuntimeMutation } from "@llamactl/core/residency/managed-runtime";
import { projectManagedCapacity } from "@llamactl/core/resources/managed-capacity";
import { memoryCalibrationKey } from "@llamactl/core/resources/memory";
import {
  listWorkloadDirs,
  listWorkloadRoutes,
  workloadRuntimeDir,
} from "@llamactl/core/workloadRuntime";
import {
  measuredCalibrationStorePath,
  readMeasuredMemoryCalibrationStrict,
} from "@llamactl/fleet-supervisor/measured-memory";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";

import type {
  AdmissionAuthority,
  AdmitRequest,
  AuthorityClaimRow,
  GenerationRecord,
  ManagedStopProof,
  ValidateParkedCredit,
} from "./admission-authority.js";
import type { NativeWakeLimits } from "./admission-store.js";
import type { InferenceHoldRecord, InferenceHolds, InferenceHoldState } from "./inference-holds.js";

import { existsSync, lstatSync, mkdirSync, readFileSync, statSync } from "../safe-fs.js";
import { modelHostCalibrationLaunch, pinModelHostStartup } from "../server/modelhost.js";
import {
  declaredModelHostMemoryGiB,
  DEFAULT_MEASURED_ENVELOPE_MAX_AGE_MS,
  measuredEnvelopeAdmissibility,
} from "../workload/admission.js";
import { modelRunStartInvocation, parseEvictTargets } from "../workload/apply.js";
import { liveLockHolder } from "../workload/lock.js";
import {
  modelHostExternalBindHost,
  type ModelHostManifest,
  ModelHostManifestSchema,
} from "../workload/modelhost-schema.js";
import { saveModelHost } from "../workload/modelhost-store.js";
import { loadNodeRunByName, nodeRunPath } from "../workload/noderun-store.js";
import { ModelRunSchema } from "../workload/schema.js";
import { defaultWorkloadsDir, loadWorkloadByNameAny, workloadPath } from "../workload/store.js";
import { evidenceForInferenceHoldGenerations } from "./inference-hold-recovery.js";
import {
  type CalibratableLaunch,
  deriveManagedLaunchCalibrationKey,
} from "./launch-calibration.js";
import {
  createManagedLaunchAdmission,
  type ManagedAdmissionReadout,
  type ManagedApplyBudget,
  ManagedApplyBudgetUnavailableError,
  type ManagedCalibrationReadout,
  type ManagedLaunchAdmission,
  type ManagedLaunchRequest,
  type ManagedNativeGenerationStatus,
  type ManagedProfileWorkloadObservation,
} from "./managed-launch-admission.js";
import {
  evaluateManagedProfileStart,
  managedProfileLaunchRefusal,
  managedProfileMemberProfiles,
  managedProfilePermit,
  readManagedProfileSelection,
} from "./managed-profile-selection.js";
import { type LocalAdmissionRuntime, openLocalAdmissionRuntime } from "./process-generation.js";
import { QUIET_SWAP_PENDING, QuietSwapWindow } from "./quiet-swap.js";
import { defaultResidencyStorePath, readResidencyStoreSnapshot } from "./store.js";

export interface VerifiedNodeCapacity {
  nodeName: string;
  memBytes: number;
  observedAtMs: number;
}

export interface NodeManagedAdmissionOptions {
  nodeName: string;
  /** Authenticated aliases of this same physical node. */
  aliases?: readonly string[];
  workloadsDir?: string;
  verifiedCapacity?: () => VerifiedNodeCapacity | undefined;
  readCapacity?: (
    includeSwapIo: boolean,
    darwinAvailability?: DarwinAvailabilityMode,
  ) => ManagedCapacitySample | undefined;
  /** DEC-3 sandbox pool carved out of the managed model ledger ceiling. */
  sandboxPoolGiB?: number | undefined;
  onCapacityAudit?: (entry: ManagedCapacityAudit) => void;
  nowMs?: () => number;
  requireExistingStore?: boolean;
  verifyJournalPair?: () => string | undefined;
  inferenceHolds?: InferenceHolds;
  validateParkedCredit?: ValidateParkedCredit | undefined;
  aroundOwnedLifecycle?: (<T>(run: () => T) => T) | undefined;
}

function unresolvedInference(state: InferenceHoldState | undefined): boolean {
  return state === "prior" || state === "unknown";
}

const MAX_CAPACITY_AGE_MS = 30_000;

export function managedAdmissionStorePath(runtimeDir: string): string {
  return join(runtimeDir, "residency-admission.db");
}

function readDesired<T>(load: () => T): T | undefined {
  try {
    return load();
  } catch {
    return undefined;
  }
}

type OwnerNodeRun = ReturnType<typeof loadNodeRunByName> | null | undefined;

function ownerNodeRun(
  opts: NodeManagedAdmissionOptions,
  workloadsDir: string,
  aliases: ReadonlySet<string>,
): OwnerNodeRun {
  const nodeRun = readDesired(() => loadNodeRunByName(opts.nodeName, workloadsDir));
  if (nodeRun === undefined) {
    return existsSync(nodeRunPath(opts.nodeName, workloadsDir)) ? undefined : null;
  }
  return nodeRun.metadata.name === opts.nodeName && aliases.has(nodeRun.spec.node)
    ? nodeRun
    : undefined;
}

function localBudget(
  opts: NodeManagedAdmissionOptions,
  workloadsDir: string,
  aliases: ReadonlySet<string>,
): number | undefined {
  const budget = baseLocalBudget(opts, workloadsDir, aliases);
  const pool = opts.sandboxPoolGiB;
  if (budget === undefined || pool === undefined || pool === 0) return budget;
  const reduced = budget - pool;
  return reduced > 0 ? reduced : undefined;
}

function baseLocalBudget(
  opts: NodeManagedAdmissionOptions,
  workloadsDir: string,
  aliases: ReadonlySet<string>,
): number | undefined {
  const nodeRun = ownerNodeRun(opts, workloadsDir, aliases);
  if (nodeRun === undefined) return undefined;
  if (nodeRun?.spec.budget !== undefined) return nodeRun.spec.budget.memoryGiB;
  const sample = opts.verifiedCapacity?.();
  if (
    sample === undefined ||
    !aliases.has(sample.nodeName) ||
    !Number.isFinite(sample.memBytes) ||
    sample.memBytes <= 0
  ) {
    return undefined;
  }
  const age = (opts.nowMs ?? Date.now)() - sample.observedAtMs;
  if (!Number.isFinite(age) || age < 0 || age > MAX_CAPACITY_AGE_MS) return undefined;
  return capacityBudgetGiB(sample.memBytes, nodeRun?.spec.residency?.safetyMarginRatio);
}

type CapacityPhase =
  | "bootstrap"
  | "profile-preflight"
  | "reservation"
  | "launch"
  | "engine-entry"
  | "spawn";

export interface ManagedCapacityAudit {
  nodeName: string;
  phase: CapacityPhase;
  ledgerCeilingGiB?: number;
  launchHeadroomGiB?: number;
  requiredHeadroomGiB?: number;
  ledgerHeldGiB?: number;
  refusal?: string;
  darwinAvailability?: DarwinAvailabilityBreakdown;
}

type CapacityLimits = { ledgerCeilingGiB: number; launchHeadroomGiB: number };
type CapacityEvidence = { darwinAvailability?: DarwinAvailabilityBreakdown };

type OwnerCapacity =
  | (CapacityLimits & { observedAtMs: number } & CapacityEvidence)
  | ({ refusal: string } & Partial<CapacityLimits> & CapacityEvidence);

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

export const MANAGED_QUIET_SWAP_PENDING = `ManagedCapacity: ${QUIET_SWAP_PENDING}`;

function capacityRefusal(reason: string): { refusal: string } {
  return { refusal: "ManagedCapacity: " + reason };
}

function capacityEvidence(sample: ManagedCapacitySample): CapacityEvidence {
  return sample.darwinAvailability === undefined
    ? {}
    : { darwinAvailability: sample.darwinAvailability };
}

function ceilingWithoutHeadroom(
  sample: ManagedCapacitySample,
  ratio: number,
  configured: number | undefined,
): number {
  // The projection proved all source, pressure and swap checks before
  // returning NoMemoryHeadroom. Stops must still be able to free memory.
  const physicalGiB = (sample.physicalBytes ?? 0) / GiB;
  const host = physicalGiB - physicalGiB * (1 - ratio);
  const cgroupLimit = sample.scope.kind === "cgroup-v2" ? sample.scope.limitBytes : null;
  const scope = cgroupLimit === null ? host : cgroupLimit / GiB;
  return Math.min(host, scope, configured ?? host);
}

function quietSwapLimit(nodeRun: OwnerNodeRun, source: ManagedCapacitySample["source"]): number {
  const policy = nodeRun?.spec.residency;
  if (source === "linux-procfs") return policy?.maxQuietSwapMiB ?? 0;
  if (source === "darwin-vm") return policy?.maxQuietDarwinSwapMiB ?? 0;
  return 0;
}

function quietSwapEnabled(nodeRun: OwnerNodeRun): boolean {
  return quietSwapLimit(nodeRun, "linux-procfs") > 0 || quietSwapLimit(nodeRun, "darwin-vm") > 0;
}

function darwinAvailabilityMode(nodeRun: OwnerNodeRun): DarwinAvailabilityMode {
  return nodeRun?.spec.residency?.darwinAvailability ?? "free";
}

function capacityPolicyKey(nodeRun: OwnerNodeRun): string {
  return JSON.stringify([
    nodeRun?.spec.node,
    nodeRun?.spec.budget?.memoryGiB,
    nodeRun?.spec.residency?.safetyMarginRatio,
    quietSwapLimit(nodeRun, "linux-procfs"),
    quietSwapLimit(nodeRun, "darwin-vm"),
    darwinAvailabilityMode(nodeRun),
  ]);
}

function createPhysicalMeasurement(
  opts: NodeManagedAdmissionOptions,
  readNodeRun: () => OwnerNodeRun,
): { measure: () => OwnerCapacity; refreshQuietSwapProof: () => void } {
  const quiet = new QuietSwapWindow();
  let policyKey: string | undefined;
  function measure(nodeRun: OwnerNodeRun): OwnerCapacity {
    const key = capacityPolicyKey(nodeRun);
    if (key !== policyKey) quiet.clear();
    policyKey = key;
    return physicalCapacity(opts, nodeRun, quiet, () => capacityPolicyKey(readNodeRun()) === key);
  }
  return {
    measure: () => measure(readNodeRun()),
    refreshQuietSwapProof(): void {
      const nodeRun = readNodeRun();
      if (!quietSwapEnabled(nodeRun)) quiet.clear();
      else measure(nodeRun);
    },
  };
}

function projectOwnerLimits(
  sample: ManagedCapacitySample,
  nowMs: number,
  ratio: number,
  configured: number | undefined,
  swapLimitMiB: number,
): CapacityLimits | ({ reason: string } & Partial<CapacityLimits>) {
  const projected = projectManagedCapacity(sample, {
    nowMs,
    safetyMarginRatio: ratio,
    maxSwapUsedGiB: (swapLimitMiB * MiB) / GiB,
    ...(configured === undefined ? {} : { configuredBudgetGiB: configured }),
  });
  if (!projected.ok && projected.reason !== "NoMemoryHeadroom") {
    return { reason: projected.reason };
  }
  const ledgerCeilingGiB = projected.ok
    ? projected.ledgerCeilingGiB
    : ceilingWithoutHeadroom(sample, ratio, configured);
  const limits = {
    ledgerCeilingGiB,
    launchHeadroomGiB: projected.ok ? projected.launchHeadroomGiB : 0,
  };
  if (configured !== undefined && configured > ledgerCeilingGiB) {
    return { ...limits, reason: "ConfiguredBudgetExceedsCapacity" };
  }
  return ledgerCeilingGiB > 0 ? limits : { ...limits, reason: "NoMemoryHeadroom" };
}

function physicalCapacity(
  opts: NodeManagedAdmissionOptions,
  nodeRun: OwnerNodeRun,
  quiet: QuietSwapWindow,
  policyStillCurrent: () => boolean,
): OwnerCapacity {
  const invalidate = (reason: string): { refusal: string } => {
    quiet.clear();
    return capacityRefusal(reason);
  };
  if (nodeRun === undefined) return invalidate("NodeBudgetUnknown");
  const sample = readDesired(() =>
    opts.readCapacity?.(quietSwapEnabled(nodeRun), darwinAvailabilityMode(nodeRun)),
  );
  if (sample === undefined) return invalidate("CapacityUnknown");
  const evidence = capacityEvidence(sample);
  const swapLimitMiB = quietSwapLimit(nodeRun, sample.source);
  const configured = nodeRun?.spec.budget?.memoryGiB;
  const ratio = nodeRun?.spec.residency?.safetyMarginRatio ?? MEMORY_BUDGET_HEADROOM_RATIO;
  const now = opts.nowMs ?? Date.now;
  const projected = projectOwnerLimits(sample, now(), ratio, configured, swapLimitMiB);
  if ("reason" in projected) {
    const { reason, ...limits } = projected;
    return { ...limits, ...invalidate(reason), ...evidence };
  }
  if (swapLimitMiB > 0) {
    if (!policyStillCurrent()) return { ...invalidate("SwapPolicyChanged"), ...evidence };
    const refusal = quiet.check(sample, now());
    if (refusal !== undefined) return { ...capacityRefusal(refusal), ...evidence };
  } else {
    quiet.clear();
  }
  const pool = opts.sandboxPoolGiB;
  if (pool === undefined || pool === 0) {
    return { ...projected, observedAtMs: sample.observedAtMs, ...evidence };
  }
  const ledgerCeilingGiB = projected.ledgerCeilingGiB - pool;
  const limits = { ...projected, ledgerCeilingGiB };
  return ledgerCeilingGiB <= 0
    ? { ...limits, ...invalidate("NoMemoryHeadroom"), ...evidence }
    : { ...limits, observedAtMs: sample.observedAtMs, ...evidence };
}

function auditCapacity(
  opts: NodeManagedAdmissionOptions,
  phase: CapacityPhase,
  capacity: OwnerCapacity,
  details: { requiredHeadroomGiB?: number; ledgerHeldGiB?: number; refusal?: string } = {},
): void {
  const measurement =
    "refusal" in capacity
      ? capacity
      : {
          ledgerCeilingGiB: capacity.ledgerCeilingGiB,
          launchHeadroomGiB: capacity.launchHeadroomGiB,
          ...(capacity.darwinAvailability === undefined
            ? {}
            : { darwinAvailability: capacity.darwinAvailability }),
        };
  try {
    opts.onCapacityAudit?.({ nodeName: opts.nodeName, phase, ...measurement, ...details });
  } catch {
    // An audit sink cannot authorize a launch or strand a reservation.
  }
}

function verifiedResident(row: AuthorityClaimRow, authority: AdmissionAuthority): boolean {
  if (row.state !== "resident" || row.kind === undefined) return false;
  const stop = authority.prepareStopRelease(row.runtimeKey, row.kind);
  return (
    stop !== undefined && row.generations.some(({ pid }) => stop.verifyGeneration(pid) === "alive")
  );
}

function launchCapacityRefusal(
  limits: CapacityLimits,
  ledgerHeldGiB: number,
  requiredHeadroomGiB: number,
): string | undefined {
  if (ledgerHeldGiB > limits.ledgerCeilingGiB)
    return capacityRefusal("LedgerCeilingExceeded").refusal;
  if (requiredHeadroomGiB > limits.launchHeadroomGiB)
    return capacityRefusal("InsufficientHeadroom").refusal;
  return undefined;
}

type PhysicalPolicy = {
  measure: () => OwnerCapacity;
  checkLaunch: (
    request: ManagedLaunchRequest,
    phase: "launch" | "engine-entry" | "spawn",
  ) => string | undefined;
};

function ownerPhysicalPolicy(
  opts: NodeManagedAdmissionOptions,
  measure: PhysicalPolicy["measure"],
  authority: AdmissionAuthority,
): PhysicalPolicy {
  return {
    measure,
    checkLaunch(request, phase): string | undefined {
      const claims = authority.snapshot();
      const pending = claims.some(
        (row) =>
          row.runtimeKey === request.runtimeKey &&
          row.state === "pending" &&
          row.kind === request.kind &&
          row.specDigest === request.effectiveSpecDigest,
      );
      if (!pending || !authority.isOperational()) return "AuthorityUnavailable";
      const unverified = claims.filter((row) => !verifiedResident(row, authority));
      const proofAtMs = (opts.nowMs ?? Date.now)();
      const fresh = measure();
      if ("refusal" in fresh) {
        auditCapacity(opts, phase, fresh);
        return fresh.refusal;
      }
      const required = fresh.observedAtMs < proofAtMs ? claims : unverified;
      const requiredHeadroomGiB = required.reduce((sum, row) => sum + row.allocationGiB, 0);
      const ledgerHeldGiB = claims.reduce((sum, row) => sum + row.allocationGiB, 0);
      const refusal = launchCapacityRefusal(fresh, ledgerHeldGiB, requiredHeadroomGiB);
      auditCapacity(opts, phase, fresh, {
        requiredHeadroomGiB,
        ledgerHeldGiB,
        ...(refusal === undefined ? {} : { refusal }),
      });
      return refusal;
    },
  };
}

type ManagedEngineGate = { mayEnter: () => boolean; refusal?: string };

function preLaunchGate(physical: PhysicalPolicy, request: ManagedLaunchRequest): ManagedEngineGate {
  let entered = false;
  const gate: ManagedEngineGate = {
    mayEnter(): boolean {
      if (entered) return true;
      if (gate.refusal !== undefined) return false;
      const refusal = physical.checkLaunch(request, "engine-entry");
      if (refusal !== undefined) {
        gate.refusal = refusal;
        return false;
      }
      entered = true;
      return true;
    },
  };
  return gate;
}

const RELEASE_HEADROOM_WAIT_MS = 10_000;
const RELEASE_HEADROOM_POLL_MS = 250;
const INSUFFICIENT_HEADROOM = capacityRefusal("InsufficientHeadroom").refusal;

async function waitForReleaseHeadroom(
  physical: PhysicalPolicy,
  request: ManagedLaunchRequest,
  signal: AbortSignal,
  checkSpawn: (() => string | undefined) | undefined,
): Promise<string | undefined> {
  const deadline = performance.now() + RELEASE_HEADROOM_WAIT_MS;
  const launchBlocked = (): string | undefined =>
    signal.aborted ? "LaunchCanceled" : checkSpawn?.();
  let refusal = physical.checkLaunch(request, "launch");
  // A dead generation may still be charged by the OS while its GPU allocations unwind.
  while (
    refusal === INSUFFICIENT_HEADROOM &&
    managedProfilePermit()?.awaitPhysicalRelease === true
  ) {
    const blocked = launchBlocked();
    if (blocked !== undefined) return blocked;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await Bun.sleep(Math.min(remaining, RELEASE_HEADROOM_POLL_MS));
    const changed = launchBlocked();
    if (changed !== undefined) return changed;
    refusal = physical.checkLaunch(request, "launch");
  }
  return refusal;
}

function launchWithPhysicalGate(
  admission: ManagedLaunchAdmission,
  physical: PhysicalPolicy,
  engineGate: AsyncLocalStorage<ManagedEngineGate>,
): ManagedLaunchAdmission["run"] {
  return (request, signal, start) =>
    admission.run(request, signal, async (commit, checkSpawn) => {
      const refusal = await waitForReleaseHeadroom(physical, request, signal, checkSpawn);
      if (refusal !== undefined) return { ran: false, detail: refusal };
      const gate = preLaunchGate(physical, request);
      const result = await engineGate.run(gate, () =>
        start(commit, () => physical.checkLaunch(request, "spawn") ?? checkSpawn?.()),
      );
      // A refusal at the first managed runtime mutation proves no engine ran.
      return gate.refusal === undefined ? result : { ran: false, detail: gate.refusal };
    });
}

type ApprovedPlan = Pick<AdmitRequest, "specDigest" | "allocationGiB"> & {
  measuredCalibrationDigest?: string;
  calibration?: ManagedCalibrationReadout;
};
type DesiredManifest = ReturnType<typeof loadWorkloadByNameAny>;
type PlanRefusal = { refusal: string };

type PlanCompiler = (
  manifest: DesiredManifest,
  describe?: boolean,
) => ApprovedPlan | PlanRefusal | undefined;

interface CalibrationOptions {
  ownerNodeId: string;
  path: string;
  nowMs: () => number;
}

function calibrationStoreState(path: string): "missing" | "present" | "unavailable" {
  try {
    return statSync(path).isFile() ? "present" : "unavailable";
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT"
      ? "missing"
      : "unavailable";
  }
}

function calibratedPlan(
  declaredGiB: number,
  specDigest: string,
  getLaunch: () => CalibratableLaunch | undefined,
  opts: CalibrationOptions,
  describe: boolean,
): ApprovedPlan | PlanRefusal {
  const declared = { allocationGiB: declaredGiB, specDigest };
  const store = calibrationStoreState(opts.path);
  if (!describe && store === "missing") return declared;
  const launch = readDesired(getLaunch);
  if (launch === undefined) return declared;
  const key = deriveManagedLaunchCalibrationKey(launch, opts.ownerNodeId);
  if (key === undefined) return declared;
  const candidateKey = memoryCalibrationKey(key);
  if (candidateKey === null) return declared;
  if (store === "unavailable") return { refusal: "ManagedCalibrationStoreUnavailable" };
  const envelope =
    store === "missing"
      ? null
      : readDesired(() => readMeasuredMemoryCalibrationStrict(candidateKey, opts.path));
  if (envelope === undefined) return { refusal: "ManagedCalibrationStoreUnavailable" };
  const use =
    envelope === null
      ? undefined
      : measuredEnvelopeAdmissibility({
          envelope,
          candidateKey,
          nowMs: opts.nowMs(),
          maxAgeMs: DEFAULT_MEASURED_ENVELOPE_MAX_AGE_MS,
        });
  const allocationGiB = use?.usable ? Math.max(declaredGiB, use.envelopeBytes / GiB) : declaredGiB;
  return {
    allocationGiB,
    specDigest,
    calibration: { key, declaredGiB, allocationGiB, measured: use?.usable === true },
    ...(use?.usable ? { measuredCalibrationDigest: key.managedLaunchDigest } : {}),
  };
}

function managedLlamacppIdleSleepRefusal(
  args: readonly string[],
  env: Readonly<NodeJS.ProcessEnv>,
  extraArgs = args,
): PlanRefusal | undefined {
  if (hasUnmanagedLlamacppIdleSleep(args))
    return { refusal: "ManagedLlamacppIdleSleepUnavailable" };
  // A preceding two-value option could consume both tokens as argument values.
  if (hasLeadingLlamacppIdleSleepOverride(extraArgs)) return undefined;
  const unverified = { refusal: "ManagedLlamacppIdleSleepConfigUnverified" };
  try {
    const xdg = env["XDG_CONFIG_HOME"] ?? "";
    const home = env["HOME"] ?? "";
    // Preserve symlink/.. traversal as the engine's filesystem lookup sees it.
    const configRoot = xdg !== "" ? xdg : `${home !== "" ? home : userInfo().homedir}/.config`;
    const files = ["/etc/llama.cpp/config.ini", `${configRoot}/llama.cpp/config.ini`];
    return files.some((file) => lstatSync(file, { throwIfNoEntry: false }) !== undefined)
      ? unverified
      : undefined;
  } catch {
    return unverified;
  }
}

function compileModelHostDesired(
  manifest: Extract<DesiredManifest, { kind: "ModelHost" }>,
  calibration: CalibrationOptions,
  describe: boolean,
): ApprovedPlan | PlanRefusal | undefined {
  if (modelHostExternalBindHost(manifest.spec) !== null)
    return { refusal: "ManagedExternalBindUnavailable" };
  const allocationGiB = declaredModelHostMemoryGiB(manifest);
  if (allocationGiB === null || allocationGiB <= 0) return undefined;
  const pinned = pinModelHostStartup(manifest);
  if (manifest.spec.engine === "llamacpp") {
    const refusal = managedLlamacppIdleSleepRefusal(manifest.spec.extraArgs, pinned.configEnv);
    if (refusal !== undefined) return refusal;
  }
  return calibratedPlan(
    allocationGiB,
    pinned.effectiveSpecDigest,
    () => modelHostCalibrationLaunch(pinned),
    calibration,
    describe,
  );
}

function compileDesired(
  manifest: DesiredManifest,
  calibration: CalibrationOptions,
  describe = false,
): ApprovedPlan | PlanRefusal | undefined {
  if (manifest.kind === "ModelHost")
    return compileModelHostDesired(manifest, calibration, describe);

  const allocationGiB = manifest.spec.resources?.expectedMemoryGiB;
  // A tensor-parallel launch needs authorization and reservations on its
  // workers as well as on the coordinator.
  if (
    allocationGiB === undefined ||
    allocationGiB <= 0 ||
    manifest.spec.gateway ||
    manifest.spec.workers.length > 0
  ) {
    return undefined;
  }
  const { workload, ...opts } = modelRunStartInvocation(manifest);
  const resolved = resolveEnv();
  const prepared = server.prepareManagedServerStart({ ...opts, resolved, key: { name: workload } });
  if ("result" in prepared) return undefined;
  const sleepRefusal = managedLlamacppIdleSleepRefusal(
    prepared.launch.args,
    process.env,
    manifest.spec.extraArgs,
  );
  if (sleepRefusal !== undefined) return sleepRefusal;
  // A retry can drop the explicit --host and fall back to the endpoint.
  const fallback = opts.endpoint?.host ?? resolved.LLAMA_CPP_HOST;
  if (server.hostBindRefusal(["--host", fallback, ...prepared.launch.args], undefined, false))
    return { refusal: "ManagedExternalBindUnavailable" };
  return calibratedPlan(
    allocationGiB,
    prepared.effectiveSpecDigest,
    () => ({ ...prepared.launch, engine: "llamacpp", env: process.env }),
    calibration,
    describe,
  );
}

function approveLaunch(
  request: ManagedLaunchRequest,
  workloadsDir: string,
  aliases: ReadonlySet<string>,
  desired: DesiredApply | undefined,
  nodeName: string,
  compile: PlanCompiler,
): ApprovedPlan | PlanRefusal | undefined {
  if (request.effectiveSpecDigest === undefined) return undefined;
  const pending = desired?.manifest;
  const manifest =
    pending?.metadata.name === request.runtimeKey
      ? pending
      : readDesired(() => loadWorkloadByNameAny(request.runtimeKey, workloadsDir));
  if (
    manifest?.kind !== request.kind ||
    manifest.metadata.name !== request.runtimeKey ||
    !manifest.spec.enabled ||
    !aliases.has(manifest.spec.node)
  ) {
    return undefined;
  }
  const approved = readDesired(() => compile(manifest));
  if (approved !== undefined && "refusal" in approved) return approved;
  if (approved?.specDigest !== request.effectiveSpecDigest) return undefined;
  const profiles = managedProfileMemberProfiles(manifest.metadata.annotations);
  if (profiles.length === 0) return approved;
  const selected = readManagedProfileSelection(defaultResidencyStorePath(), nodeName);
  const decision = evaluateManagedProfileStart(selected, profiles, managedProfilePermit());
  return decision.ok ? approved : { refusal: decision.reason };
}

function allowsProfileServing(
  nodeName: string,
  aliases: ReadonlySet<string>,
  workloadsDir: string,
  workload: string,
): boolean {
  const manifest = readDesired(() => loadWorkloadByNameAny(workload, workloadsDir));
  if (manifest === undefined || !manifest.spec.enabled || !aliases.has(manifest.spec.node))
    return false;
  const profiles = managedProfileMemberProfiles(manifest.metadata.annotations);
  if (profiles.length === 0) return true;
  const selection = readManagedProfileSelection(defaultResidencyStorePath(), nodeName);
  return evaluateManagedProfileStart(selection, profiles).ok;
}

function parseDesired(input: unknown): DesiredManifest | undefined {
  const run = ModelRunSchema.safeParse(input);
  if (run.success) return run.data;
  const host = ModelHostManifestSchema.safeParse(input);
  return host.success ? host.data : undefined;
}

function checkManagedApply(
  manifest: DesiredManifest,
  authority: AdmissionAuthority,
  budgetGiB: number | undefined,
  compile: PlanCompiler,
): ManagedApplyBudget | undefined {
  if (!manifest.spec.enabled) return undefined;
  if (budgetGiB === undefined || !Number.isFinite(budgetGiB) || budgetGiB <= 0) {
    throw new ManagedApplyBudgetUnavailableError();
  }
  const approved = compile(manifest);
  if (approved === undefined)
    throw new Error("ManagedSpecUnknown: managed apply cannot pin this manifest");
  if ("refusal" in approved) throw new Error(approved.refusal);
  const claims = authority.snapshot();
  const runtimeKey = manifest.metadata.name;
  const current = claims.find((row) => row.runtimeKey === runtimeKey);
  if (
    parseEvictTargets(manifest).length > 0 ||
    (current !== undefined &&
      (current.kind !== manifest.kind || current.specDigest !== approved.specDigest))
  ) {
    throw new Error("ManagedReplacementRequiresProfile: use a verified profile transition");
  }
  const decision = evaluateManagedAdmission({
    budgetGiB,
    incoming: { ...approved, runtimeKey, kind: manifest.kind },
    claims,
  });
  if (decision.kind === "refuse") throw new Error(`${decision.reason}: ${decision.detail}`);
  if (decision.kind === "join-pending")
    throw new Error("ManagedLaunchPending: the same workload is already loading");
  const reservedAfter =
    decision.kind === "admit"
      ? decision.committedGiB
      : claims.reduce((total, claim) => total + claim.allocationGiB, 0);
  return { ok: true, budget: budgetGiB, reservedAfter };
}

function profileReplacement(
  workload: string,
  workloadsDir: string,
  aliases: ReadonlySet<string>,
  compile: PlanCompiler,
): (ApprovedPlan & { runtimeKey: string; kind: ManagedWorkloadKind }) | PlanRefusal {
  const manifest = readDesired(() => loadWorkloadByNameAny(workload, workloadsDir));
  if (
    manifest === undefined ||
    !aliases.has(manifest.spec.node) ||
    !manifest.spec.enabled ||
    parseEvictTargets(manifest).length > 0
  ) {
    return { refusal: `ManagedReplacementSpecUnknown: ${workload}` };
  }
  const plan = readDesired(() => compile(manifest));
  if (plan === undefined) return { refusal: `ManagedReplacementSpecUnknown: ${workload}` };
  if ("refusal" in plan) return { refusal: `${plan.refusal}: ${workload}` };
  return { ...plan, runtimeKey: workload, kind: manifest.kind };
}

function preflightManagedProfile(
  plan: Parameters<NonNullable<ManagedLaunchAdmission["preflightProfile"]>>[0],
  opts: {
    authority: AdmissionAuthority;
    budget: number | undefined;
    workloadsDir: string;
    aliases: ReadonlySet<string>;
    compile: PlanCompiler;
  },
): string | undefined {
  const { authority, budget, workloadsDir, aliases, compile } = opts;
  if (!authority.isOperational()) return "AuthorityUnavailable";
  const claims = authority.snapshot();
  const victims = new Set(plan.victims);
  const planned = new Set([...plan.retained, ...plan.victims]);
  const unexpected = claims.find((row) => row.state !== "resident" || !planned.has(row.runtimeKey));
  if (unexpected !== undefined) return `ManagedUnplannedRuntime: ${unexpected.runtimeKey}`;
  const unverifiedVictim = plan.victims.find((name) => {
    const row = claims.find((claim) => claim.runtimeKey === name);
    return (
      row?.state !== "resident" ||
      row.kind === undefined ||
      authority.prepareStopRelease(name, row.kind) === undefined
    );
  });
  if (unverifiedVictim !== undefined) return `ManagedVictimUnverified: ${unverifiedVictim}`;

  const unverifiedRetained = plan.retained.find(
    (name) => !claims.some((row) => row.runtimeKey === name && verifiedResident(row, authority)),
  );
  if (unverifiedRetained !== undefined) return `ManagedRetainedUnverified: ${unverifiedRetained}`;

  const projected: ManagedAdmissionClaim[] = claims.filter((row) => !victims.has(row.runtimeKey));
  for (const name of plan.replacements) {
    const incoming = profileReplacement(name, workloadsDir, aliases, compile);
    if ("refusal" in incoming) return incoming.refusal;
    const decision = evaluateManagedAdmission({ budgetGiB: budget, incoming, claims: projected });
    if (decision.kind === "refuse") return `${decision.reason}: ${decision.detail}`;
    if (decision.kind !== "admit") return `ManagedReplacementUnverified: ${name}`;
    projected.push({ ...incoming, state: "pending", claimId: `profile:${name}` });
  }
  return undefined;
}

function profileWorkload(
  opts: NodeManagedAdmissionOptions,
  resolved: ReturnType<typeof resolveEnv>,
  authority: AdmissionAuthority,
  workload: string,
  kind: ManagedWorkloadKind,
): ManagedProfileWorkloadObservation | undefined {
  const unknown = { state: "unknown" } as const;
  if (
    opts.verifyJournalPair?.() !== undefined ||
    !authority.isOperational() ||
    unresolvedInference(opts.inferenceHolds?.state(workload))
  ) {
    return unknown;
  }
  const claim = authority.snapshot().find((row) => row.runtimeKey === workload);
  if (claim === undefined) return undefined;
  if (claim.kind !== kind || claim.state !== "resident" || claim.native !== undefined)
    return unknown;
  const proof = authority.prepareStopRelease(workload, kind);
  const pid = claim.generations.at(-1)?.pid;
  if (proof === undefined || pid === undefined || proof.verifyGeneration(pid) !== "alive")
    return unknown;
  const routes = readDesired(() => listWorkloadRoutes(resolved, workload));
  return routes?.some((route) => route.kind === kind && route.pid === pid)
    ? { state: "running", allocationGiB: claim.allocationGiB }
    : unknown;
}

interface RuntimeRecord {
  name: string;
  kind: ManagedWorkloadKind;
  pid: number | undefined;
}

function localRuntimeRecords(resolved: ReturnType<typeof resolveEnv>): RuntimeRecord[] {
  const records: RuntimeRecord[] = [];
  if (existsSync(join(resolved.LOCAL_AI_RUNTIME_DIR, "llama-server.pid"))) {
    records.push({ name: "", kind: "ModelRun", pid: undefined });
  }
  for (const name of listWorkloadDirs(resolved)) {
    const key = { name };
    if (existsSync(join(workloadRuntimeDir(resolved, key), "llama-server.pid"))) {
      records.push({
        name,
        kind: "ModelRun",
        pid: server.readServerPid(key, resolved) ?? undefined,
      });
    }
    const hostPid = modelhostPidFile(resolved, key);
    if (existsSync(hostPid)) {
      records.push({
        name,
        kind: "ModelHost",
        pid: readDesired(() => Number(readFileSync(hostPid, "utf8").trim())),
      });
    }
    if (existsSync(modelhostStartingFile(resolved, key))) {
      records.push({ name, kind: "ModelHost", pid: readModelHostStarting(key, resolved)?.pid });
    }
  }
  return records;
}

function verifyLocalInventory(
  resolved: ReturnType<typeof resolveEnv>,
  runtime: LocalAdmissionRuntime,
): boolean {
  const claims = runtime.authority.snapshot();
  return localRuntimeRecords(resolved).every(({ name, kind, pid }) => {
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
    const captured = runtime.capture(pid);
    if (captured?.birthId !== undefined) {
      return claims.some(
        (row) =>
          row.runtimeKey === name &&
          row.kind === kind &&
          row.generations.some((gen) => gen.pid === pid && gen.birthId === captured.birthId),
      );
    }
    try {
      process.kill(pid, 0);
      return false;
    } catch (error: unknown) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  });
}

function managedReadout(
  opts: NodeManagedAdmissionOptions,
  authority: AdmissionAuthority,
  budgetGiB: () => number | undefined,
): ManagedAdmissionReadout {
  const operational = opts.verifyJournalPair?.() === undefined && authority.isOperational();
  const selection = operational
    ? readManagedProfileSelection(defaultResidencyStorePath(), opts.nodeName)
    : { kind: "unknown" as const };
  return {
    ownerNodeId: opts.nodeName,
    ledger: operational ? "available" : "unavailable",
    profile:
      selection.kind === "selected"
        ? { kind: selection.kind, profile: selection.profile }
        : { kind: selection.kind },
    budgetGiB: operational ? (budgetGiB() ?? null) : null,
    claims: operational
      ? authority.snapshot().map((claim) => ({
          workload: claim.runtimeKey,
          kind: claim.kind ?? null,
          state: claim.state,
          allocationGiB: claim.allocationGiB,
          ...(opts.inferenceHolds === undefined
            ? {}
            : { inferenceHold: opts.inferenceHolds.state(claim.runtimeKey) }),
        }))
      : [],
  };
}

function nativeGenerationStatus(
  opts: NodeManagedAdmissionOptions,
  resolved: ReturnType<typeof resolveEnv>,
  authority: AdmissionAuthority,
): ManagedNativeGenerationStatus | undefined {
  if (opts.verifyJournalPair?.() !== undefined || !authority.isOperational()) return undefined;
  const nativeGenerationsObservedAtMs = (opts.nowMs ?? Date.now)();
  const nativeGenerations = authority.readCurrentGenerations().flatMap(({ pid, ...row }) => {
    if (unresolvedInference(opts.inferenceHolds?.state(row.workload))) return [];
    const routes = readDesired(() => listWorkloadRoutes(resolved, row.workload));
    return routes?.some((route) => route.kind === row.kind && route.pid === pid) ? [row] : [];
  });
  return { nativeGenerationsObservedAtMs, nativeGenerations };
}

function managedEndpoint(
  opts: NodeManagedAdmissionOptions,
  resolved: ReturnType<typeof resolveEnv>,
  authority: AdmissionAuthority,
  workload: string,
): { host: string; port: number; engine: string } | undefined {
  if (opts.verifyJournalPair?.() !== undefined || !authority.isOperational()) return undefined;
  const route = readDesired(() => listWorkloadRoutes(resolved, workload))?.[0];
  return route === undefined
    ? undefined
    : { host: route.host, port: route.port, engine: route.engine };
}

function inferenceEngineGeneration(
  opts: NodeManagedAdmissionOptions,
  resolved: ReturnType<typeof resolveEnv>,
  authority: AdmissionAuthority,
  workload: string,
): GenerationRecord | undefined {
  if (opts.verifyJournalPair?.() !== undefined || !authority.isOperational()) return undefined;
  const route = readDesired(() => listWorkloadRoutes(resolved, workload))?.[0];
  if (route === undefined) return undefined;
  const generation = authority
    .snapshot()
    .filter((row) => row.runtimeKey === workload)
    .flatMap((row) => row.generations)
    .findLast((candidate) => candidate.pid === route.pid && candidate.birthId !== undefined);
  return generation !== undefined && authority.judgeRecordedGeneration(generation) === "alive"
    ? generation
    : undefined;
}

function unidentifiedInferenceHoldEvidence(
  holdRows: readonly InferenceHoldRecord[],
  generations: readonly GenerationRecord[],
  routePid: number | undefined,
  judge: (generation: GenerationRecord) => "alive" | "dead" | "unknown",
): "unchanged" | "changed" | "gone" | undefined {
  const identified = holdRows.flatMap((row) =>
    row.generation === undefined ? [] : [row.generation],
  );
  const identifiedEvidence = evidenceForInferenceHoldGenerations(identified, routePid, judge);
  const mixedIdentityIsStrictlyUnchanged =
    identified.length === 0 || identifiedEvidence === "unchanged";
  const unidentified = holdRows.filter((row) => row.generation === undefined);
  const created = unidentified.flatMap((row) =>
    row.createdAtMs !== undefined && Number.isFinite(row.createdAtMs) ? [row.createdAtMs] : [],
  );
  const createdIncomplete =
    unidentified.length > 0 &&
    unidentified.some((row) => row.createdAtMs === undefined || !Number.isFinite(row.createdAtMs));
  const unique = [
    ...new Map(generations.map((generation) => [JSON.stringify(generation), generation])).values(),
  ];
  const verdicts = new Map<GenerationRecord, "alive" | "dead" | "unknown">(
    unique.map((generation) => [generation, judge(generation)]),
  );
  if (!createdIncomplete && mixedIdentityIsStrictlyUnchanged && created.length > 0) {
    const earliest = Math.min(...created);
    const current = unique.find(
      (generation) =>
        generation.pid === routePid &&
        verdicts.get(generation) === "alive" &&
        generation.startTimeMs !== undefined &&
        Number.isFinite(generation.startTimeMs) &&
        generation.startTimeMs <= earliest,
    );
    if (
      current !== undefined &&
      unique.every((generation) => generation === current || verdicts.get(generation) === "dead")
    )
      return "unchanged";
  }
  return unique.length > 0 && unique.every((generation) => verdicts.get(generation) === "dead")
    ? "gone"
    : "changed";
}

function inferenceHoldGenerationEvidence(
  opts: NodeManagedAdmissionOptions,
  resolved: ReturnType<typeof resolveEnv>,
  authority: AdmissionAuthority,
  workload: string,
  recorded?: readonly GenerationRecord[],
): "unchanged" | "changed" | "gone" | undefined {
  if (opts.verifyJournalPair?.() !== undefined || !authority.isOperational()) return undefined;
  const route = readDesired(() => listWorkloadRoutes(resolved, workload))?.[0];
  if (recorded !== undefined && recorded.length > 0) {
    return evidenceForInferenceHoldGenerations(recorded, route?.pid, (generation) =>
      authority.judgeRecordedGeneration(generation),
    );
  }
  const rows = authority.snapshot().filter((row) => row.runtimeKey === workload);
  if (rows.length === 0) return undefined;
  const generations = rows.flatMap((row) => row.generations);
  const judge = (generation: GenerationRecord): "alive" | "dead" | "unknown" =>
    authority.judgeRecordedGeneration(generation);
  const holdRows = opts.inferenceHolds?.recordedHolds?.(workload);
  if (holdRows?.some((row) => row.generation === undefined) === true) {
    return unidentifiedInferenceHoldEvidence(holdRows, generations, route?.pid, judge);
  }
  return evidenceForInferenceHoldGenerations(generations, route?.pid, judge);
}

function verifyManagedDesiredOwner(
  manifest: DesiredManifest,
  workloadsDir: string,
  aliases: ReadonlySet<string>,
  inferenceHolds: InferenceHolds | undefined,
): void {
  const name = manifest.metadata.name;
  if (unresolvedInference(inferenceHolds?.state(name)))
    throw new Error("ManagedInferenceUnresolved");
  if (!existsSync(workloadPath(name, workloadsDir))) return;
  const previous = readDesired(() => loadWorkloadByNameAny(name, workloadsDir));
  if (previous?.kind !== manifest.kind || !aliases.has(previous.spec.node)) {
    throw new Error("ManagedManifestConflict: the stored workload has a different owner or kind");
  }
}

function stopWithInferenceFence(
  authority: AdmissionAuthority,
  holds: InferenceHolds | undefined,
): NonNullable<ManagedLaunchAdmission["prepareStopRelease"]> {
  return (workload, kind): ManagedStopProof | undefined => {
    const clear = (): boolean => holds === undefined || holds.state(workload) === "clear";
    const proof = clear() ? authority.prepareStopRelease(workload, kind) : undefined;
    return proof === undefined
      ? undefined
      : {
          ...proof,
          verifyGeneration: (pid) => (clear() ? proof.verifyGeneration(pid) : "unknown"),
        };
  };
}

function loopbackRefused(host: "127.0.0.1" | "::1", port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const settle = (refused: boolean): void => {
      socket.destroy();
      resolve(refused);
    };
    socket.once("error", (error: NodeJS.ErrnoException) => {
      settle(error.code === "ECONNREFUSED");
    });
    socket.once("connect", () => {
      settle(false);
    });
    socket.setTimeout(500, () => {
      settle(false);
    });
  });
}

function inactiveHostDesiredBytes(
  name: string,
  dir: string,
  manifest: ModelHostManifest,
): string | null {
  const path = workloadPath(name, dir);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return null;
  if (!entry.isFile()) throw new Error("ManagedManifestConflict");
  const bytes = readFileSync(path, "utf8");
  const prior = loadWorkloadByNameAny(name, dir);
  if (
    prior.kind !== "ModelHost" ||
    prior.metadata.name !== name ||
    prior.spec.enabled ||
    prior.spec.node !== manifest.spec.node ||
    prior.spec.endpoint.host !== manifest.spec.endpoint.host ||
    prior.spec.endpoint.port !== manifest.spec.endpoint.port
  )
    throw new Error("ManagedManifestConflict");
  return bytes;
}

type DesiredApply = { manifest: DesiredManifest; inactiveHostBefore: string | null | undefined };

function desiredApply(manifest: DesiredManifest, workloadsDir: string): DesiredApply {
  const inactiveHostBefore =
    manifest.kind === "ModelHost" && !manifest.spec.enabled
      ? readDesired(() => inactiveHostDesiredBytes(manifest.metadata.name, workloadsDir, manifest))
      : undefined;
  return { manifest, inactiveHostBefore };
}

async function storeInactiveModelHost(
  deps: {
    opts: NodeManagedAdmissionOptions;
    resolved: ReturnType<typeof resolveEnv>;
    workloadsDir: string;
    authority: AdmissionAuthority;
    desired: AsyncLocalStorage<DesiredApply>;
  },
  workload: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { opts, resolved, workloadsDir, authority, desired } = deps;
  const apply = desired.getStore();
  const manifest = apply?.manifest;
  if (
    apply?.inactiveHostBefore === undefined ||
    manifest?.kind !== "ModelHost" ||
    manifest.metadata.name !== workload
  )
    return undefined;
  const name = manifest.metadata.name;
  const { port } = manifest.spec.endpoint;
  if (
    modelHostExternalBindHost(manifest.spec) !== null ||
    manifest.spec.extraArgs.some((arg) => /^(?:--port|-p)(?:=|$)/.test(arg))
  )
    return undefined;
  const directory = workloadRuntimeDir(resolved, { name });
  const provenInactive = (): boolean => {
    const controller = liveLockHolder(workloadsDir);
    if (
      signal?.aborted === true ||
      (controller !== null && controller !== process.pid) ||
      opts.verifyJournalPair?.() !== undefined ||
      (opts.inferenceHolds?.state(name) ?? "clear") !== "clear" ||
      authority.snapshot().some((claim) => claim.runtimeKey === name) ||
      !authority.isOperational() ||
      lstatSync(directory, { throwIfNoEntry: false }) !== undefined
    )
      return false;
    const history = readResidencyStoreSnapshot(defaultResidencyStorePath(), { busyTimeoutMs: 250 });
    if (!history.present) return true;
    return (
      !("error" in history) &&
      history.lifecycle !== undefined &&
      history.lastSucceededAtMs !== undefined &&
      !history.nonterminal.some((row) => row.model === name) &&
      !history.lifecycle.some((row) => row.model === name) &&
      !Object.hasOwn(history.lastSucceededAtMs, name)
    );
  };
  try {
    if (
      !provenInactive() ||
      inactiveHostDesiredBytes(name, workloadsDir, manifest) !== apply.inactiveHostBefore
    )
      return undefined;
    const ports = await Promise.all([
      loopbackRefused("127.0.0.1", port),
      loopbackRefused("::1", port),
    ]);
    if (
      !ports.every(Boolean) ||
      !provenInactive() ||
      inactiveHostDesiredBytes(name, workloadsDir, manifest) !== apply.inactiveHostBefore
    )
      return undefined;
  } catch {
    return undefined;
  }
  // Checking again and saving in the same turn keeps a pending launch or a
  // changed desired manifest from interleaving with the no-op disable.
  return saveModelHost(manifest, workloadsDir);
}

function managedDesiredStops(
  opts: NodeManagedAdmissionOptions,
  resolved: ReturnType<typeof resolveEnv>,
  authority: AdmissionAuthority,
  desired: AsyncLocalStorage<DesiredApply>,
  workloadsDir: string,
): Pick<ManagedLaunchAdmission, "prepareStopRelease" | "storeInactiveModelHost"> {
  return {
    prepareStopRelease: stopWithInferenceFence(authority, opts.inferenceHolds),
    storeInactiveModelHost: storeInactiveModelHost.bind(null, {
      opts,
      resolved,
      workloadsDir,
      authority,
      desired,
    }),
  };
}

type ColdResidentGeneration = { pid: number; runtimeGeneration: string };
type ColdResidentReader = (
  workload: string,
  specDigest: string,
) => ColdResidentGeneration | undefined;

function coldResidentReader(
  resolved: ReturnType<typeof resolveEnv>,
  runtime: LocalAdmissionRuntime,
  verifyJournalPair: NodeManagedAdmissionOptions["verifyJournalPair"],
): ColdResidentReader {
  return (workload, specDigest): ColdResidentGeneration | undefined => {
    if (verifyJournalPair?.() !== undefined || !runtime.authority.isOperational()) return undefined;
    const resident = runtime.authority
      .snapshot()
      .find(
        (row) =>
          row.runtimeKey === workload &&
          row.kind === "ModelRun" &&
          row.state === "resident" &&
          row.specDigest === specDigest,
      );
    const generation = resident?.generations.at(-1);
    if (resident === undefined || generation?.birthId === undefined) return undefined;
    const live = runtime.capture(generation.pid);
    if (
      live?.birthId !== generation.birthId ||
      server.readServerPid({ name: workload }, resolved) !== generation.pid
    )
      return undefined;
    return {
      pid: generation.pid,
      runtimeGeneration: createHash("sha256")
        .update(JSON.stringify([resident.claimId, resident.generationVersion, generation.birthId]))
        .digest("hex"),
    };
  };
}

function readManagedRuntimePid(
  resolved: ReturnType<typeof resolveEnv>,
  name: string,
): number | undefined {
  const key = { name };
  const run = server.readServerPid(key, resolved);
  const host = readModelHostState(key, resolved)?.pid ?? readModelHostStarting(key, resolved)?.pid;
  return run !== null && host !== undefined ? undefined : (run ?? host);
}

function readOwnedCalibration(
  compile: PlanCompiler,
  workloadsDir: string,
  aliases: ReadonlySet<string>,
  workload: string,
): ManagedCalibrationReadout | undefined {
  const manifest = readDesired(() => loadWorkloadByNameAny(workload, workloadsDir));
  if (
    manifest?.metadata.name !== workload ||
    !manifest.spec.enabled ||
    !aliases.has(manifest.spec.node)
  ) {
    return undefined;
  }
  const plan = readDesired(() => compile(manifest, true));
  return plan === undefined || "refusal" in plan ? undefined : plan.calibration;
}

function planCompiler(ownerNodeId: string, nowMs: () => number): PlanCompiler {
  const calibration = { ownerNodeId, path: measuredCalibrationStorePath(), nowMs };
  return (manifest, describe) => compileDesired(manifest, calibration, describe);
}

interface NodeManagedAdmission {
  admission: ManagedLaunchAdmission;
  authority: AdmissionAuthority;
  readColdResidentGeneration: ColdResidentReader;
  readNativeWakeLimits(): NativeWakeLimits | undefined;
  refreshQuietSwapProof: () => void;
  verifyActivation: () => string | undefined;
}

function verifyManagedActivation(
  opts: NodeManagedAdmissionOptions,
  authority: AdmissionAuthority,
  physical: PhysicalPolicy | undefined,
  budgetGiB: () => number | undefined,
  inspectRuntime: () => string | undefined,
): string | undefined {
  if (!authority.isOperational()) return "AuthorityUnavailable";
  const measured = physical?.measure();
  if (measured === undefined) {
    if (budgetGiB() === undefined) return "BudgetUnknown";
  } else {
    auditCapacity(opts, "bootstrap", measured);
    if ("refusal" in measured) return measured.refusal;
  }
  return inspectRuntime();
}

function readNativeWakeLimits(
  opts: NodeManagedAdmissionOptions,
  physical: PhysicalPolicy | undefined,
  inspectAllocation: () => string | undefined,
): NativeWakeLimits | undefined {
  if (inspectAllocation() !== undefined) return undefined;
  const measured = physical?.measure();
  if (measured === undefined) return undefined;
  auditCapacity(opts, "launch", measured);
  return "refusal" in measured ? undefined : measured;
}

async function openManagedAdmissionRuntime(
  opts: NodeManagedAdmissionOptions,
  resolved: ReturnType<typeof resolveEnv>,
  runtimeDir: string,
  budgetGiB: () => number | undefined,
): Promise<LocalAdmissionRuntime> {
  mkdirSync(runtimeDir, { recursive: true });
  return await openLocalAdmissionRuntime({
    storePath: managedAdmissionStorePath(runtimeDir),
    requireExisting: opts.requireExistingStore,
    budgetGiB,
    readPidFile: (name) => readManagedRuntimePid(resolved, name),
    nativeAllocationFence: {
      verifyOwner: () => opts.verifyJournalPair?.() === undefined,
      validateParkedCredit: opts.validateParkedCredit,
    },
  });
}

export async function openNodeManagedAdmission(
  opts: NodeManagedAdmissionOptions,
): Promise<NodeManagedAdmission> {
  const pool = opts.sandboxPoolGiB;
  if (pool !== undefined && (!Number.isFinite(pool) || pool < 0)) {
    throw new Error("SandboxPoolInvalid");
  }
  return await openValidatedNodeManagedAdmission(opts);
}

async function openValidatedNodeManagedAdmission(
  opts: NodeManagedAdmissionOptions,
): Promise<NodeManagedAdmission> {
  const resolved = resolveEnv();
  const runtimeDir = resolved.LOCAL_AI_RUNTIME_DIR;
  const workloadsDir = opts.workloadsDir ?? defaultWorkloadsDir();
  const aliases = new Set([opts.nodeName, ...(opts.aliases ?? [])]);
  const compile = planCompiler(opts.nodeName, opts.nowMs ?? Date.now);
  const desired = new AsyncLocalStorage<DesiredApply>();
  const engineGate = new AsyncLocalStorage<ManagedEngineGate>();
  const measurement = createPhysicalMeasurement(opts, () =>
    ownerNodeRun(opts, workloadsDir, aliases),
  );
  const measure = opts.readCapacity === undefined ? undefined : measurement.measure;
  const budgetGiB = (): number | undefined => {
    if (measure === undefined) return localBudget(opts, workloadsDir, aliases);
    const measured = measure();
    auditCapacity(opts, "reservation", measured);
    return "refusal" in measured ? undefined : measured.ledgerCeilingGiB;
  };
  const runtime = await openManagedAdmissionRuntime(opts, resolved, runtimeDir, budgetGiB);
  const { authority } = runtime;
  const physical = measure && ownerPhysicalPolicy(opts, measure, authority);
  const runOwnedLifecycle = <T>(run: () => T): T =>
    withManagedRuntimeMutation(
      runtimeDir,
      () =>
        opts.verifyJournalPair?.() === undefined &&
        runtime.authority.isOperational() &&
        (engineGate.getStore()?.mayEnter() ?? true),
      () => (opts.aroundOwnedLifecycle === undefined ? run() : opts.aroundOwnedLifecycle(run)),
    );
  const inspectRuntime = (): string | undefined =>
    opts.verifyJournalPair?.() ?? managedInventoryRefusal(resolved, runtime);
  const inspectAllocation = (): string | undefined =>
    inspectRuntime() ?? authority.nativeAllocationRefusal();
  const admission = createManagedLaunchAdmission({
    runOwnedLifecycle,
    authority,
    capture: (_request, pid) => runtime.capture(pid),
    inspectRuntime: inspectAllocation,
    resolve: (request) => {
      const profileRefusal = authority.nativeAllocationRefusal() ?? managedProfileLaunchRefusal();
      if (profileRefusal !== undefined) return { refusal: profileRefusal };
      if (unresolvedInference(opts.inferenceHolds?.state(request.runtimeKey))) {
        return { refusal: "ManagedInferenceUnresolved" };
      }
      return resolveEnv().LOCAL_AI_RUNTIME_DIR === runtimeDir
        ? approveLaunch(request, workloadsDir, aliases, desired.getStore(), opts.nodeName, compile)
        : undefined;
    },
  });
  return {
    admission: {
      ...admission,
      ...managedDesiredStops(opts, resolved, authority, desired, workloadsDir),
      ...(physical === undefined
        ? {}
        : { run: launchWithPhysicalGate(admission, physical, engineGate) }),
      ownsNode: (name) => aliases.has(name),
      ownerNodeId: opts.nodeName,
      readStatus: () => managedReadout(opts, runtime.authority, budgetGiB),
      readNativeGenerationStatus: () => nativeGenerationStatus(opts, resolved, authority),
      inspectInferenceHoldGeneration: (workload, recorded) =>
        inferenceHoldGenerationEvidence(opts, resolved, authority, workload, recorded),
      readInferenceEngineGeneration: (workload) =>
        inferenceEngineGeneration(opts, resolved, authority, workload),
      readManagedEndpoint: (workload) => managedEndpoint(opts, resolved, authority, workload),
      readCalibration: readOwnedCalibration.bind(null, compile, workloadsDir, aliases),
      allowsManagedServing: (workload) =>
        opts.verifyJournalPair?.() === undefined && authority.allowsServing(workload),
      allowsProfileServing: (workload) =>
        allowsProfileServing(opts.nodeName, aliases, workloadsDir, workload),
      observeProfileWorkload: profileWorkload.bind(null, opts, resolved, runtime.authority),
      preflightProfile(plan): string | undefined {
        const runtimeRefusal = inspectAllocation();
        if (runtimeRefusal !== undefined) return runtimeRefusal;
        const unresolved = plan.victims.find((name) =>
          unresolvedInference(opts.inferenceHolds?.state(name)),
        );
        if (unresolved !== undefined) return `ManagedInferenceUnresolved: ${unresolved}`;
        const measured = physical?.measure();
        if (measured !== undefined) {
          auditCapacity(opts, "profile-preflight", measured);
          if ("refusal" in measured) return measured.refusal;
        }
        return preflightManagedProfile(plan, {
          authority: runtime.authority,
          budget: measured?.ledgerCeilingGiB ?? budgetGiB(),
          workloadsDir,
          aliases,
          compile,
        });
      },
      async withDesiredManifest<T>(
        input: unknown,
        apply: (owned: boolean, budget?: ManagedApplyBudget) => Promise<T>,
      ): Promise<T> {
        const manifest = parseDesired(input);
        if (manifest === undefined || !aliases.has(manifest.spec.node)) return await apply(false);
        verifyManagedDesiredOwner(manifest, workloadsDir, aliases, opts.inferenceHolds);
        const inventoryError = manifest.spec.enabled ? inspectAllocation() : undefined;
        if (inventoryError !== undefined) throw new Error(inventoryError);
        const budget = checkManagedApply(manifest, runtime.authority, budgetGiB(), compile);
        return await desired.run(desiredApply(manifest, workloadsDir), () => apply(true, budget));
      },
    },
    authority,
    readColdResidentGeneration: coldResidentReader(resolved, runtime, opts.verifyJournalPair),
    readNativeWakeLimits: () => readNativeWakeLimits(opts, physical, inspectAllocation),
    refreshQuietSwapProof: measurement.refreshQuietSwapProof,
    verifyActivation: () =>
      verifyManagedActivation(opts, authority, physical, budgetGiB, inspectRuntime),
  };
}

function managedInventoryRefusal(
  resolved: ReturnType<typeof resolveEnv>,
  runtime: LocalAdmissionRuntime,
): string | undefined {
  return readDesired(() => verifyLocalInventory(resolved, runtime)) === true
    ? undefined
    : "ManagedRuntimeInventoryUnknown";
}
