// #284 (DF-11): read-only `llamactl residency status` and `residency plan`,
// plus the #278 (DF-05) operator `residency force-unload`. Status routes one
// residencyStatus.query through the dispatcher, bounded by the exported
// withNodeQueryDeadline helper, and renders the serving process's NodeRun policy,
// memory budget, node-local residency store, lifecycle rows, lease/drain state,
// bound sessions, the advisory idle-eviction window and the read-only ranking
// read-out (resident set and drain charges as the unified proxy's ranker sees
// them) plus, per oMLX host, the serving process's native/process-fallback/
// unknown mode; it never wakes a model and never mutates. plan is the read-only
// dry-run profile switch: it routes one residencyPlan.query and renders budget
// source, victims, replacements, protected workloads or a refusal reason; a
// refusal is a successful dry-run answer and exits 0, never starting, stopping,
// loading or writing the store. status, plan, profiles, cancel-operation and force-unload take
// --managed; with it, they read the named authenticated managed agent (pinned
// HTTPS or tunnel) and refuse with ManagedOwnerUnavailable instead of answering
// from this process. cancel-operation --managed reaches the owner process that
// holds the in-flight controller of an apply-profile --managed switch.
// profiles is the read-only manifest read-out of the declared --to
// targets: it lists each residency profile's members (with their
// protected/disabled flags), the pinned workloads and any duplicate workload
// names on the node, without ever opening the store.
// apply-profile is the dry-run-by-default profile switch (wired: it records an
// operation and stops/starts workloads when run with --execute --yes).
// cancel-operation requests an abort of one of those in-flight switches by
// operationId; it is process-local and destructive. With --dry-run it instead
// sends one read-only residencyCancelOperationPreview query and never aborts.
// force-unload is the other deliberate mutation here: it drives a workload through
// the lease fence, revoking active leases and auditing any revocation as an
// operator override (an idle unload, with no leases held, writes no lease audit
// row). With --dry-run, force-unload instead sends one read-only
// residencyForceUnloadPreview query and never revokes, releases or stops.
// evict-idle is the operator-initiated idle eviction (#519): dry by
// default (one residencyEvictIdle query), and with --yes it stamps the durable
// idle hold on each targeted LOCAL manifest before the fenced stop, keeping it
// only on rows that come back evicted; release-idle clears that hold. Workloads
// with no local manifest are never targeted (there is nothing to hold).
// release-session (#520) is the per-session counterpart of force-unload: it
// drops one session binding by id through residencyReleaseSession — never
// draining, revoking leases or stopping the workload — so the DF-05 leases of
// in-flight requests stay held and LeasesActive still fences their stop.
// --managed routes it to the authenticated managed owner whose session registry
// holds the binding.
// resolve-inference-hold asks the owner to verify an engine idle and then
// delete its unresolved inference holds and clear the execution-group fence;
// --dry-run sends the read-only residencyResolveInferenceHoldPreview instead,
// and --managed routes either to the authenticated managed owner.
// Non-JSON load/unload refusals name the blocking lease/session counts when
// the agent reports them (controlRefusalLine).

import type { NodeClient, noderunSchema } from "@llamactl/remote";

import { workloadReconciler, workloadStore } from "@llamactl/remote";

import {
  getAuthenticatedAgentClientByName,
  getGlobals,
  getNodeClientByName,
} from "../dispatcher.js";
import { required } from "../required.js";
import { formatResidencyKnobs } from "./noderun-helpers.js";
import { withNodeQueryDeadline } from "./workload.js";

const USAGE = `Usage: llamactl residency <subcommand>

Subcommands:
  status --node <name> [--json [--include-generations]] [--managed]   Read-only residency status: NodeRun policy, memory budget, the serving process's residency store, its per-model lifecycle rows and exclusive-group violations, its per-workload lease/drain state, its bound sessions (refs, idle-timeout expiry), the advisory idle-eviction window, and the read-only ranking read-out (resident preference, resident set and drain charges). Never wakes a model or mutates state. With --include-generations, the JSON includes verified generations from a managed owner. With --managed, reads the named authenticated managed agent (pinned HTTPS or tunnel) and refuses with ManagedOwnerUnavailable instead of answering from this process.
  plan --node <name> --to <profile> [--from <profile>] [--json] [--managed]   Read-only dry-run profile switch: budget source, victims, replacements, protected workloads or refusal. Never starts, stops, loads or writes the store. With --managed, reads the named authenticated managed agent (pinned HTTPS or tunnel) and refuses with ManagedOwnerUnavailable instead of answering from this process; it is the read-only preview of apply-profile --managed.
  profiles --node <name> [--json] [--managed]   Read-only listing of declared residency profiles (the --to targets for plan/apply-profile), their members (protected/disabled), pinned workloads and duplicate names. Manifests only; never reads the store, wakes a model or mutates. With --managed, reads the named authenticated managed agent (pinned HTTPS or tunnel) and refuses with ManagedOwnerUnavailable instead of answering from this process; it lists the --to targets apply-profile --managed accepts.
  apply-profile --node <name> --to <profile> [--from <profile>] [--managed] [--json]   Dry-run by default. Use --managed on a managed owner. Add --execute --yes to run the switch and record an operation.
  load <workload> --node <name> [--execute --yes] [--json]   Preview loading an enabled workload on its managed owner. Execution uses the owner admission and readiness gates.
  unload <workload> --node <name> [--wait-seconds <1-60>] [--execute --yes] [--json]   Preview stopping an idle, unprotected workload on its managed owner. A wait drains active leases before stopping. Execution leaves the desired manifest enabled, so eligible workloads can load again.
  cancel-operation <operationId> --yes [--node <name>] [--json] [--dry-run] [--managed]   Request an abort of an in-flight profile switch started by apply-profile --execute --yes in the process serving <node> (an agent serve process); it stops before its next step boundary. Process-local: a switch run in-process by a local-endpoint CLI invocation cannot be cancelled from another CLI invocation. Requires --yes. Add --dry-run (in place of --yes) for a read-only preview via one residencyCancelOperationPreview query: what the cancel would answer (would-request-cancel / not-found / already-terminal / not-owned-by-this-process); it never delivers the abort. With --managed, sends the cancel (or the --dry-run preview) to the named authenticated managed agent (pinned HTTPS or tunnel) that runs switches started by apply-profile --managed, and refuses with ManagedOwnerUnavailable instead of answering from this process.
  force-unload <workload> --reason <text> --yes [--node <name>] [--json] [--dry-run] [--managed]   Operator override of the stop fence: revoke active leases (audited as an operator override), then stop the workload. Destructive; requires --yes. Reports the released session ids when a session registry is installed. Add --dry-run (in place of --yes) for a read-only preview via one residencyForceUnloadPreview query: the lease ids it would revoke and the session ids it would release; it never revokes, releases or stops. With --managed, sends the forced unload (or the --dry-run preview) to the named authenticated managed agent (pinned HTTPS or tunnel) and refuses with ManagedOwnerUnavailable instead of answering from this process.
  resolve-inference-hold <workload> --reason <text> --yes [--node <name>] [--json] [--dry-run] [--managed]   Resolve a fenced workload's durable inference holds after verifying the engine is reachable, every llama.cpp slot is idle on consecutive reads, the engine generation is safe, and no current execution is in flight. Deletes the workload's prior-incarnation hold rows and the holds of its settled fenced dispatches, releases their leases, writes an audit row, and clears the owner fence when no hold remains for the group. Destructive; requires --yes. Add --dry-run (in place of --yes) for a read-only preview via one residencyResolveInferenceHoldPreview query: the same verification, then the hold ids it would delete and whether the fence would clear; it never deletes, releases, clears or audits. With --managed, sends the resolution (or the --dry-run preview) to the named authenticated managed agent (pinned HTTPS or tunnel) that owns the hold journal and fence, and refuses with ManagedOwnerUnavailable instead of answering from this process.
  evict-idle --node <name> [--yes] [--json]   Operator-initiated idle eviction: dry by default (one residencyEvictIdle query reports the window and which residents would be evicted). Add --yes to stamp the durable idle hold on each targeted local manifest and run the fenced stop, keeping the hold only on workloads that come back evicted. Workloads with no local manifest are reported skipped (NotHeld) and never targeted. Destructive with --yes. With --managed, previews the dry run on the named authenticated managed agent (pinned HTTPS or tunnel), showing the owner's rows as reported, and refuses with ManagedOwnerUnavailable instead of answering from this process; --managed with --yes is refused.
  release-idle <workload> [--json]   Clear the durable idle hold from a local ModelRun or ModelHost manifest so the reconciler may start it again. Reports whether the hold was released, absent, or the manifest does not exist.
  release-session <sessionId> --yes [--force] [--node <name>] [--json] [--dry-run] [--managed]   Operator release of one session binding by id: drops only the binding; the DF-05 leases of in-flight requests stay held, so LeasesActive still fences their stop. An idle binding drops; an in-flight binding refuses unless --force is given. Requires --yes. Add --dry-run (in place of --yes) for a read-only preview via one residencyReleaseSessionPreview query: what the release would answer (released / SessionInFlight / SessionNotFound / Unavailable / SessionsUnknown); it never drops the binding. With --managed, sends the release (or the --dry-run preview) to the named authenticated managed agent (pinned HTTPS or tunnel) whose session registry holds the binding, and refuses with ManagedOwnerUnavailable instead of answering from this process.

Example:
  llamactl residency status --node <name> [--json] [--managed]
  llamactl residency status --node <name> --json --include-generations
  llamactl residency plan --node <name> --to <profile> [--json] [--managed]
  llamactl residency profiles --node <name> [--json] [--managed]
  llamactl residency apply-profile --node <name> --to <profile> [--from <profile>] [--managed] [--execute --yes]
  llamactl residency cancel-operation <operationId> --yes [--managed]
  llamactl residency force-unload <workload> --reason <text> --yes
  llamactl residency evict-idle --node <name> [--yes] [--json] [--managed]
  llamactl residency release-idle <workload> [--json]
  llamactl residency release-session <sessionId> --yes [--node <name>] [--managed]
`;

export type ResidencyStatusView = Awaited<ReturnType<NodeClient["residencyStatus"]["query"]>>;

export type ResidencyPlanView = Awaited<ReturnType<NodeClient["residencyPlan"]["query"]>>;

export type ResidencyProfilesView = Awaited<ReturnType<NodeClient["residencyProfiles"]["query"]>>;

export type ResidencyForceUnloadView = Awaited<
  ReturnType<NodeClient["residencyForceUnload"]["mutate"]>
>;

export type ResidencyForceUnloadPreviewView = Awaited<
  ReturnType<NodeClient["residencyForceUnloadPreview"]["query"]>
>;

type ResidencyApplyProfileRefusalView = {
  reason: string;
  detail: string;
  retryAfterMs?: number;
  workloads?: string[];
};

export type ResidencyApplyProfileView = Omit<
  Awaited<ReturnType<NodeClient["residencyApplyProfile"]["mutate"]>>,
  "refusal"
> & {
  refusal?: ResidencyApplyProfileRefusalView;
};

export type ResidencyCancelOperationView = Awaited<
  ReturnType<NodeClient["residencyCancelOperation"]["mutate"]>
>;

export type ResidencyCancelOperationPreviewView = Awaited<
  ReturnType<NodeClient["residencyCancelOperationPreview"]["query"]>
>;

// #519 evict-idle view: tRPC strips `| undefined` from optional row fields, so
// the schema-authored result is not assignable to the client view under
// exactOptionalPropertyTypes. Re-declare the widened row/result locally; the
// runtime payload always carries the same keys.
type EvictIdleKind = "modelrun" | "modelhost";
type EvictIdleRow = {
  workload: string;
  action: "would-evict" | "evicted" | "skipped";
  kind?: EvictIdleKind;
  idleSinceMs?: number;
  dueAtMs?: number;
  reason?: string;
  detail?: string;
};
type EvictIdleResult =
  | { ok: false; reason: string; knobScopeWarnings?: string[] | undefined }
  | {
      ok: true;
      dryRun: boolean;
      windowSeconds: number;
      rows: EvictIdleRow[];
      knobScopeWarnings?: string[] | undefined;
    };

// #519 ranking view: an agent older than the cooldown/tier read-out omits
// cooldownCharged/drainTier/degradedTier/loadCredited even though the
// current schema always carries them. Re-declare the ranking section
// locally with those fields optional (the same way the evict-idle row
// above is re-declared), so the renderer reads them without tripping
// no-unnecessary-condition.
type RankingCharge = { model: string; untilMs: number };
type RankingLoadCredit = { model: string; expectedReadyAtMs: number };
type RankingUnavailableReason =
  | "NotServingNode"
  | "UnifiedProxyOff"
  | "StoreAbsent"
  | "StoreUnreadable"
  | "LifecycleUnreadable";
type RankingSectionRender =
  | { status: "disabled"; scope: "serving-process" }
  | { status: "unavailable"; scope: "serving-process"; reason: RankingUnavailableReason }
  | {
      status: "available";
      scope: "serving-process";
      advisory: true;
      residentPreference: number;
      coldLoadPenaltyMs: number;
      resident: string[];
      drainCharged: string[];
      cooldownCharged?: RankingCharge[];
      drainTier?: string[];
      degradedTier?: string[];
      loadCredited?: RankingLoadCredit[];
    };

export type ResidencyReleaseSessionView = Awaited<
  ReturnType<NodeClient["residencyReleaseSession"]["mutate"]>
>;

export type ResidencyReleaseSessionPreviewView = Awaited<
  ReturnType<NodeClient["residencyReleaseSessionPreview"]["query"]>
>;

export interface ResidencyDeps {
  getNodeClientByName?: typeof getNodeClientByName;
  workloadsDir?: string;
  now?: () => Date;
}

// tRPC output typing strips `| undefined` from optional properties, so the
// schema-authored ResidencyStatus is not assignable to ResidencyStatusView
// under exactOptionalPropertyTypes. Re-widen policy.residency from the NodeRun
// schema so both the client view and the assembled payload render.
type ResidencyRenderInput = Omit<ResidencyStatusView, "policy" | "ranking"> & {
  policy: { present: false } | { present: true; residency: noderunSchema.NodeRunResidency };
  ranking?: RankingSectionRender;
};

function pushWarningLines(lines: string[], warnings: readonly string[] | undefined): void {
  if (warnings !== undefined && warnings.length > 0) {
    for (const w of warnings) {
      lines.push(`Warning:    ${w}`);
    }
  }
}

// #284 (DF-11): build the age suffix for a nonterminal operation row. Each
// field is appended independently: "started" when createdAtMs is a finite
// number and "last progress" when updatedAtMs is a finite number. When
// neither is, it returns the empty string so older agents without
// timestamps render the same line as before (Part of #284).
function nonterminalProgressSuffix(
  op: { createdAtMs?: number; updatedAtMs?: number },
  nowMs: number,
): string {
  const parts: string[] = [];
  if (typeof op.createdAtMs === "number" && Number.isFinite(op.createdAtMs)) {
    parts.push(`started ${formatMs(Math.max(0, nowMs - op.createdAtMs))} ago`);
  }
  if (typeof op.updatedAtMs === "number" && Number.isFinite(op.updatedAtMs)) {
    parts.push(`last progress ${formatMs(Math.max(0, nowMs - op.updatedAtMs))} ago`);
  }
  return parts.length > 0 ? `  ${parts.join("  ")}` : "";
}

export function renderResidencyStatus(s: ResidencyRenderInput, nowMs: number = Date.now()): string {
  const lines: string[] = [];
  lines.push(`Node:       ${s.node}`);
  lines.push(`NodeRun:    ${s.nodeRun.present ? "present" : "absent"}`);
  lines.push(`Policy:     ${s.policy.present ? JSON.stringify(s.policy.residency) : "none"}`);
  pushEffectivePolicyLine(lines, s.effectivePolicy);
  if (s.darwinAvailability !== undefined) {
    lines.push(
      `Darwin availability: ${s.darwinAvailability.mode}${s.darwinAvailability.defaulted ? " (default)" : ""}`,
    );
  }
  pushWarningLines(lines, s.knobScopeWarnings);
  pushWarningLines(lines, s.shadowedNodeRunWarnings);
  pushWarningLines(lines, s.invalidNodeRunWarnings);
  pushWarningLines(lines, s.inertKnobWarnings);
  lines.push(`Budget:     ${s.budget.memoryGiB.toFixed(1)} GiB (source: ${s.budget.source})`);
  if (!s.store.present) {
    lines.push(`Store:      not present at ${s.store.path} (scope: serving-process)`);
  } else if ("error" in s.store) {
    lines.push(`Store:      error at ${s.store.path}: ${s.store.error} (scope: serving-process)`);
  } else {
    lines.push(`Store:      ${s.store.path} (scope: serving-process)`);
    lines.push(`Nonterminal: ${String(s.store.nonterminalCount)}`);
    for (const op of s.store.nonterminal) {
      const suffix = nonterminalProgressSuffix(op, nowMs);
      lines.push(
        `  ${op.operationId}  ${op.model}  ${op.phase} -> ${op.targetState}  ${op.reservationGiB.toFixed(1)} GiB${suffix}`,
      );
    }
  }
  pushLifecycleLines(lines, s.lifecycle);
  pushOmlxNativeLines(lines, s.omlxNative);
  pushIdleEvictionLines(lines, s.idleEviction, nowMs);
  pushSwitchGateLines(lines, s.switchGates, nowMs);
  pushRankingLines(lines, s.ranking, nowMs);
  pushManagedLines(lines, s.managed);
  pushLeaseLines(lines, s.leases);
  pushSessionLines(lines, s.sessions);
  lines.push(
    `Note:       store is the serving process's node-local store, not ${s.node}'s coordinator state`,
  );
  return lines.join("\n") + "\n";
}

type ManagedRender = NonNullable<ResidencyRenderInput["managed"]>;
type ManagedClaimRender = ManagedRender["claims"][number];
type ManagedExecutionRender = NonNullable<ManagedRender["execution"]>[number];

function managedClaimLine(claim: ManagedClaimRender): string {
  const hold = claim.inferenceHold === undefined ? "" : `  inference hold ${claim.inferenceHold}`;
  return `  ${claim.workload}  ${claim.state}  ${claim.allocationGiB.toFixed(1)} GiB${hold}`;
}

function managedExecutionWait(group: ManagedExecutionRender): string {
  return typeof group.oldestQueuedWaitMs === "number" &&
    Number.isFinite(group.oldestQueuedWaitMs) &&
    group.oldestQueuedWaitMs >= 0
    ? `  oldest ${formatMs(group.oldestQueuedWaitMs)}`
    : "";
}

// An agent that predates fence classification sends no reason; keep the bare
// marker it always printed rather than inventing one.
function managedExecutionFence(group: ManagedExecutionRender): string {
  if (!group.fenced) return "";
  return (
    "  fenced" +
    (group.fenceReason === undefined ? "" : ` ${group.fenceReason}`) +
    (group.fenceWorkload === undefined ? "" : `  workload ${group.fenceWorkload}`) +
    (group.fenceDurationMs === undefined ? "" : `  duration ${String(group.fenceDurationMs)} ms`) +
    (group.fenceBytesReceived === undefined ? "" : `  bytes ${String(group.fenceBytesReceived)}`)
  );
}

function managedExecutionLine(group: ManagedExecutionRender): string {
  // #284 (DF-11): show the owner's oldest queued wait per execution group, matching the Workloads console (Part of #284).
  return `  ${group.group}  ${String(group.executing)} active  ${String(group.queued)} queued${managedExecutionWait(group)}${managedExecutionFence(group)}`;
}

function pushManagedLines(lines: string[], managed: ResidencyRenderInput["managed"]): void {
  if (managed === undefined) return;
  const { profile, budgetGiB, claims, execution } = managed;
  const selected = profile.kind === "selected" ? profile.profile : profile.kind;
  const budget = budgetGiB === null ? "unknown" : `${budgetGiB.toFixed(1)} GiB`;
  lines.push(
    `Managed:    ${managed.ownerNodeId} · ${selected} · ledger ${managed.ledger} · ${budget}`,
  );
  for (const claim of claims) lines.push(managedClaimLine(claim));
  for (const group of execution ?? []) lines.push(managedExecutionLine(group));
}

function pushLifecycleLines(lines: string[], lifecycle: ResidencyRenderInput["lifecycle"]): void {
  if (lifecycle === undefined) {
    return;
  }
  if (lifecycle.status === "unavailable") {
    const detail =
      lifecycle.reason === "StoreUnreadable" ? "store unreadable" : "lifecycle rows unreadable";
    lines.push(`Lifecycle:  unavailable (${detail}; scope: serving-process)`);
    return;
  }
  lines.push(
    `Lifecycle:  ${String(lifecycle.workloads.length)} workload(s) (scope: serving-process)`,
  );
  for (const w of lifecycle.workloads) {
    lines.push(`  ${w.model}  ${w.state}  group ${w.group ?? "-"}  version ${String(w.version)}`);
  }
  if (lifecycle.exclusiveViolations.length === 0) {
    lines.push("Exclusive:  no violations");
    return;
  }
  for (const v of lifecycle.exclusiveViolations) {
    lines.push(`Exclusive:  violation in ${v.group}: ${v.members.join(", ")}`);
  }
}

// #284: the serving process's per-oMLX-host capability read-out. A host on the
// native contract needs no explanation; a process-fallback or unknown host
// carries the reason and/or the HTTP status that decided its mode.
function pushOmlxNativeLines(lines: string[], native: ResidencyRenderInput["omlxNative"]): void {
  if (native === undefined || native.workloads.length === 0) {
    return;
  }
  lines.push(
    `Native:     ${String(native.workloads.length)} oMLX host(s) (scope: ${native.scope})`,
  );
  for (const w of native.workloads) {
    const parts: string[] = [];
    if (w.mode !== "native") {
      if (w.reason !== null) parts.push(w.reason);
      if (w.httpStatus !== null) parts.push(`HTTP ${String(w.httpStatus)}`);
    }
    const suffix = parts.length === 0 ? "" : ` (${parts.join(", ")})`;
    lines.push(`  ${w.workload}  ${w.endpoint}  ${w.mode}${suffix}`);
  }
}

function pushLeaseLines(lines: string[], leases: ResidencyRenderInput["leases"]): void {
  if (leases.status === "unavailable") {
    lines.push(`Leases:     unavailable (no lease registry installed; scope: serving-process)`);
    return;
  }
  lines.push(`Leases:     ${String(leases.workloads.length)} workload(s) (scope: serving-process)`);
  for (const w of leases.workloads) {
    lines.push(
      `  ${w.workload}  ${w.phase}  epoch ${String(w.epoch)}  active ${String(w.activeLeaseCount)}  waiters ${String(w.waiters)}`,
    );
  }
  lines.push(
    `Audit:      ${String(leases.recentAudit.length)} of ${String(leases.auditCount)} forced unload(s)`,
  );
  for (const a of leases.recentAudit) {
    lines.push(
      `  ${a.workload}  epoch ${String(a.epoch)}  revoked ${String(a.revokedCount)}  reason ${a.reason ?? "-"}`,
    );
  }
}

function pushEffectivePolicyLine(
  lines: string[],
  effective: ResidencyRenderInput["effectivePolicy"],
): void {
  if (effective === undefined) {
    return;
  }
  lines.push(`Effective:  ${formatResidencyKnobs(effective)}`);
}

function pushSessionLines(lines: string[], sessions: ResidencyRenderInput["sessions"]): void {
  if (sessions === undefined) {
    return;
  }
  if (sessions.status === "unavailable") {
    lines.push(
      `Sessions:   unavailable (${SESSIONS_UNAVAILABLE[sessions.reason]}; scope: ${sessions.scope})`,
    );
    return;
  }
  lines.push(
    `Sessions:   ${String(sessions.sessions.length)} bound (idle timeout ${formatMs(sessions.idleTimeoutMs)}; scope: ${sessions.scope})`,
  );
  // refs > 0 means the session is in flight (no expiry); refs 0 always
  // carries the remaining idle-timeout window.
  for (const s of sessions.sessions) {
    const state = s.expiresInMs === null ? "in flight" : `expires in ${formatMs(s.expiresInMs)}`;
    lines.push(`  ${s.workload}  ${s.sessionId}  refs ${String(s.refs)}  ${state}`);
  }
}

type SessionsUnavailableReason = Extract<
  NonNullable<ResidencyRenderInput["sessions"]>,
  { status: "unavailable" }
>["reason"];

const SESSIONS_UNAVAILABLE: Record<SessionsUnavailableReason, string> = {
  NoRegistry: "no session registry installed",
  SessionsUnknown: "session registry unreadable",
  SnapshotUnsupported: "session registry has no snapshot",
};

function pushIdleEvictionLines(
  lines: string[],
  idle: ResidencyRenderInput["idleEviction"],
  nowMs: number,
): void {
  if (idle === undefined) {
    return;
  }
  if (idle.status === "disabled") {
    lines.push(`Idle evict: disabled (scope: ${idle.scope})`);
    return;
  }
  if (idle.status === "unavailable") {
    lines.push(
      `Idle evict: unavailable (${IDLE_EVICTION_UNAVAILABLE[idle.reason]}; scope: ${idle.scope})`,
    );
    return;
  }
  lines.push(
    `Idle evict: window ${String(idle.idleEvictSeconds)}s, ${String(idle.workloads.length)} ready workload(s) (advisory; scope: ${idle.scope})`,
  );
  for (const w of idle.workloads) {
    const sessionHold = w.sessionHold;
    let state: string;
    if (w.due) {
      state = "due";
    } else if (w.minResidencyUntilMs !== undefined) {
      state = `held MinResidency for ${formatMs(Math.max(0, w.minResidencyUntilMs - nowMs))}`;
    } else if (sessionHold?.reason === "SessionsActive") {
      state = `held SessionsActive: ${sessionHold.sessions.join(", ")}`;
    } else if (sessionHold?.reason === "SessionsUnknown") {
      state = "held SessionsUnknown";
    } else if (w.dueAtMs === null) {
      state = "not due (activity unknown)";
    } else if (w.dueAtMs > nowMs) {
      state = `not due (due in ${formatMs(w.dueAtMs - nowMs)})`;
    } else {
      state = "not due (leased or draining)";
    }
    lines.push(`  ${w.workload}  ${state}  leases ${String(w.activeLeaseCount)}`);
  }
}

type IdleEvictionUnavailableReason = Extract<
  NonNullable<ResidencyRenderInput["idleEviction"]>,
  { status: "unavailable" }
>["reason"];

const IDLE_EVICTION_UNAVAILABLE: Record<IdleEvictionUnavailableReason, string> = {
  NotServingNode: "not the serving node",
  LeasesUnavailable: "no lease registry installed",
  StoreUnreadable: "store unreadable",
  LifecycleUnreadable: "lifecycle rows unreadable",
};

function pushSwitchGateLines(
  lines: string[],
  gates: ResidencyRenderInput["switchGates"],
  nowMs: number,
): void {
  if (gates === undefined) {
    return;
  }
  if (gates.status === "disabled") {
    lines.push(`Switch gates: disabled (scope: ${gates.scope})`);
    return;
  }
  if (gates.status === "unavailable") {
    lines.push(
      `Switch gates: unavailable (${SWITCH_GATES_UNAVAILABLE[gates.reason]}; scope: ${gates.scope})`,
    );
    return;
  }
  lines.push(
    `Switch gates: cooldown ${String(gates.switchCooldownSeconds)}s, min residency ${String(gates.minResidencySeconds)}s (advisory; scope: ${gates.scope})`,
  );
  pushSwitchCooldownLine(lines, gates, nowMs);
  for (const w of gates.workloads) {
    const state = w.held
      ? `held MinResidency for ${formatMs(Math.max(0, w.minResidencyUntilMs - nowMs))}`
      : "min residency met";
    lines.push(`  ${w.workload}  ${state}`);
  }
}

type SwitchGatesAvailable = Extract<
  NonNullable<ResidencyRenderInput["switchGates"]>,
  { status: "available" }
>;

function pushSwitchCooldownLine(lines: string[], gates: SwitchGatesAvailable, nowMs: number): void {
  if (gates.switchCooldownSeconds === 0) {
    lines.push("  cooldown: off");
  } else if (gates.cooldownActive && gates.cooldownUntilMs !== null) {
    lines.push(`  cooldown: active for ${formatMs(Math.max(0, gates.cooldownUntilMs - nowMs))}`);
  } else if (gates.lastSwitchAtMs === null) {
    lines.push("  cooldown: clear (no recorded switch)");
  } else {
    lines.push("  cooldown: clear");
  }
}

type SwitchGatesUnavailableReason = Extract<
  NonNullable<ResidencyRenderInput["switchGates"]>,
  { status: "unavailable" }
>["reason"];

const SWITCH_GATES_UNAVAILABLE: Record<SwitchGatesUnavailableReason, string> = {
  NotServingNode: "not the serving node",
  StoreUnreadable: "store unreadable",
  LifecycleUnreadable: "lifecycle rows unreadable",
};

function pushRankingLines(
  lines: string[],
  ranking: ResidencyRenderInput["ranking"],
  nowMs: number,
): void {
  if (ranking === undefined) {
    return;
  }
  if (ranking.status === "disabled") {
    lines.push(`Ranking: disabled (scope: ${ranking.scope})`);
    return;
  }
  if (ranking.status === "unavailable") {
    lines.push(
      `Ranking: unavailable (${RANKING_UNAVAILABLE[ranking.reason]}; scope: ${ranking.scope})`,
    );
    return;
  }
  lines.push(
    `Ranking: resident preference ${String(ranking.residentPreference)}, cold-load penalty ${String(ranking.coldLoadPenaltyMs)}ms (advisory; scope: ${ranking.scope})`,
  );
  lines.push(`  resident: ${ranking.resident.length === 0 ? "none" : ranking.resident.join(", ")}`);
  if (ranking.drainCharged.length > 0) {
    lines.push(`  drain charged: ${ranking.drainCharged.join(", ")}`);
  }
  const loadCredited = ranking.loadCredited ?? [];
  if (loadCredited.length > 0) {
    const entries = loadCredited.map(
      (e) => `${e.model} ready in ${formatMs(Math.max(0, e.expectedReadyAtMs - nowMs))}`,
    );
    lines.push(`  load credited: ${entries.join(", ")}`);
  }
  const cooldownCharged = ranking.cooldownCharged ?? [];
  if (cooldownCharged.length > 0) {
    const entries = cooldownCharged.map(
      (e) => `${e.model} for ${formatMs(Math.max(0, e.untilMs - nowMs))}`,
    );
    lines.push(`  cooldown charged: ${entries.join(", ")}`);
  }
  const drainTier = ranking.drainTier ?? [];
  if (drainTier.length > 0) {
    lines.push(`  drain tier: ${drainTier.join(", ")}`);
  }
  const degradedTier = ranking.degradedTier ?? [];
  if (degradedTier.length > 0) {
    lines.push(`  degraded tier: ${degradedTier.join(", ")}`);
  }
}

const RANKING_UNAVAILABLE: Record<RankingUnavailableReason, string> = {
  NotServingNode: "not the serving node",
  UnifiedProxyOff: "unified proxy off",
  StoreAbsent: "no residency store",
  StoreUnreadable: "store unreadable",
  LifecycleUnreadable: "lifecycle rows unreadable",
};

function formatMs(ms: number): string {
  if (ms < 1000) return `${String(ms)}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m ${String(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return `${String(hours)}h ${String(minutes % 60)}m`;
}

export function formatRefusalRetry(retryAfterMs: number | null | undefined): string | null {
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
    return null;
  }
  return formatMs(Math.ceil(retryAfterMs));
}

// #284 (DF-11): a managed read answers from the named authenticated managed
// owner, never from this process; when that owner cannot be named or reached,
// refuse with ManagedOwnerUnavailable rather than fall back to a local answer.
function reportManagedOwnerUnavailable(
  verb:
    | "status"
    | "plan"
    | "profiles"
    | "cancel-operation"
    | "release-session"
    | "force-unload"
    | "resolve-inference-hold"
    | "evict-idle",
  node: string,
  err: unknown,
  json: boolean,
): number {
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ reason: "ManagedOwnerUnavailable", node }, null, 2)}\n`,
    );
  } else {
    process.stderr.write(`residency ${verb}: ManagedOwnerUnavailable: ${(err as Error).message}\n`);
  }
  return 1;
}

type StatusFlags =
  | {
      json: boolean;
      node: string | undefined;
      includeGenerations: boolean;
      managed: boolean;
    }
  | { exit: number };

function parseStatusArgs(args: string[]): StatusFlags {
  let json = false;
  let includeGenerations = false;
  let managed = false;
  let node: string | undefined;
  let i = 0;
  while (i < args.length) {
    const arg = required(args[i]);
    switch (arg) {
      case "--json":
        json = true;
        i += 1;
        continue;
      case "--managed":
        managed = true;
        i += 1;
        continue;
      case "--include-generations":
        includeGenerations = true;
        i += 1;
        continue;
      case "-h":
      case "--help":
        process.stdout.write(USAGE);
        return { exit: 0 };
      case "--node": {
        const value = args[i + 1];
        if (value === undefined) {
          process.stderr.write("residency status: --node requires a value\n");
          return { exit: 1 };
        }
        node = value;
        i += 2;
        continue;
      }
    }
    if (arg.startsWith("--node=")) {
      node = arg.slice("--node=".length);
      i += 1;
      continue;
    }
    process.stderr.write(`residency status: unknown argument ${arg}\n`);
    return { exit: 1 };
  }
  if (includeGenerations && !json) {
    process.stderr.write("residency status: --include-generations requires --json\n");
    return { exit: 1 };
  }
  return { json, node, includeGenerations, managed };
}

async function runResidencyStatus(args: string[], deps: ResidencyDeps): Promise<number> {
  const parsed = parseStatusArgs(args);
  if ("exit" in parsed) return parsed.exit;
  const node = parsed.node ?? getGlobals().nodeName ?? "";
  if (node === "") {
    process.stderr.write(`residency status: --node <name> is required\n${USAGE}`);
    return 1;
  }
  if (node === "all") {
    process.stderr.write("residency status: --node all is not supported; name one node\n");
    return 1;
  }
  try {
    const client =
      deps.getNodeClientByName?.(node) ??
      (parsed.managed
        ? getAuthenticatedAgentClientByName(node, getGlobals())
        : getNodeClientByName(node));
    const status = await withNodeQueryDeadline(node, () =>
      client.residencyStatus.query(
        parsed.includeGenerations ? { node, includeGenerations: true } : { node },
      ),
    );
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(renderResidencyStatus(status, (deps.now?.() ?? new Date()).getTime()));
    return 0;
  } catch (err) {
    if (parsed.managed) {
      return reportManagedOwnerUnavailable("status", node, err, parsed.json);
    }
    process.stderr.write(`residency status: ${(err as Error).message}\n`);
    return 1;
  }
}

function renderResidencyPlanLabel(label: string, value: string): string {
  return `${label.padEnd(14)}${value}`;
}

function joinPlanList(items: readonly string[]): string {
  return items.length === 0 ? "none" : items.join(", ");
}

function renderPlanInFlightLines(plan: ResidencyPlanView): string[] {
  const id = plan.inFlightOperationId;
  if (typeof id === "string" && id !== "") {
    return [renderResidencyPlanLabel("InFlight:", id)];
  }
  return [];
}

function formatPlanStep(step: ResidencyPlanView["steps"][number], index: number): string {
  let line = `  ${String(index + 1)}. ${step.kind}`;
  if (Array.isArray(step.workloads) && step.workloads.length > 0) {
    line += ` ${step.workloads.join(", ")}`;
  }
  if (typeof step.freedGiB === "number" && Number.isFinite(step.freedGiB)) {
    line += ` (frees ${step.freedGiB.toFixed(1)} GiB)`;
  }
  if (typeof step.reservationGiB === "number" && Number.isFinite(step.reservationGiB)) {
    line += ` (reserves ${step.reservationGiB.toFixed(1)} GiB)`;
  }
  if (typeof step.profile === "string" && step.profile !== "") {
    line += ` -> ${step.profile}`;
  }
  return line;
}

function renderPlanStepLines(steps: ResidencyPlanView["steps"]): string[] {
  if (!Array.isArray(steps) || steps.length === 0) {
    return [];
  }
  return ["Steps:", ...steps.map((step, i) => formatPlanStep(step, i))];
}

function renderPlanReservationLines(plan: ResidencyPlanView): string[] {
  // No store property at all (older agent omits it).
  if (plan.store === undefined) {
    return [];
  }
  // Store does not apply to this node — skip the block entirely.
  if (plan.storeAppliesToNode === false) {
    return [];
  }
  const store = plan.store;
  // Unreadable store: the refusal detail already names the error.
  if ("error" in store) {
    return [];
  }
  // Store file absent.
  if (!store.present) {
    return [renderResidencyPlanLabel("Reservations:", "none (no residency store)")];
  }
  // Readable store with no pending operations.
  if (store.nonterminalCount === 0 && store.nonterminal.length === 0) {
    return [renderResidencyPlanLabel("Reservations:", "none")];
  }
  // Readable store with pending nonterminal operations.
  const lines: string[] = [
    renderResidencyPlanLabel("Reservations:", `${String(store.nonterminalCount)} pending`),
  ];
  for (const row of store.nonterminal) {
    const reservationGiB = row.reservationGiB;
    const gib =
      typeof reservationGiB === "number" && Number.isFinite(reservationGiB)
        ? `${reservationGiB.toFixed(1)} GiB`
        : "unknown GiB";
    lines.push(`  ${row.operationId}  ${row.model}  ${row.phase} -> ${row.targetState}  ${gib}`);
  }
  return lines;
}

function renderPlanDeadlineLines(plan: ResidencyPlanView): string[] {
  // Only on ok, non-noop plans with a valid deadline.
  if (
    plan.ok &&
    !plan.noop &&
    typeof plan.deadlineMs === "number" &&
    Number.isFinite(plan.deadlineMs)
  ) {
    return [renderResidencyPlanLabel("Deadline:", new Date(plan.deadlineMs).toISOString())];
  }
  return [];
}

// Part of #519: both advisory lists print as `Warning:` lines directly after
// `Budget:` when the plan carries one and directly after `Mode:` when it does
// not, knob-scope first so the mis-scoped knob reads before the knob it makes inert.
function renderPlanWarningLines(plan: ResidencyPlanView): string[] {
  const warnings = [...(plan.knobScopeWarnings ?? []), ...(plan.inertKnobWarnings ?? [])];
  return warnings.map((w) => renderResidencyPlanLabel("Warning:", w));
}

export function renderResidencyPlan(
  req: { node: string; to: string; from: string | null },
  plan: ResidencyPlanView,
): string {
  const lines: string[] = [];
  lines.push(renderResidencyPlanLabel("Node:", req.node));
  lines.push(renderResidencyPlanLabel("Switch:", `${req.from ?? "(current)"} -> ${req.to}`));
  lines.push(
    renderResidencyPlanLabel("Mode:", "dry-run (no starts, stops, loads or store writes)"),
  );
  if (plan.budget !== undefined) {
    lines.push(
      renderResidencyPlanLabel(
        "Budget:",
        `${plan.budget.memoryGiB.toFixed(1)} GiB (source: ${plan.budget.source})`,
      ),
    );
  }
  lines.push(...renderPlanWarningLines(plan));
  lines.push(...renderPlanInFlightLines(plan));
  lines.push(...renderPlanReservationLines(plan));
  if (plan.ok) {
    lines.push(renderResidencyPlanLabel("Result:", plan.noop ? "ok (noop)" : "ok"));
    lines.push(renderResidencyPlanLabel("Victims:", joinPlanList(plan.victims)));
    lines.push(renderResidencyPlanLabel("Replacements:", joinPlanList(plan.replacements)));
    lines.push(renderResidencyPlanLabel("Protected:", joinPlanList(plan.protected)));
    lines.push(renderResidencyPlanLabel("Retained:", joinPlanList(plan.retained)));
    lines.push(renderResidencyPlanLabel("Skipped:", joinPlanList(plan.skipped)));
    lines.push(renderResidencyPlanLabel("Before:", `${plan.beforeGiB.toFixed(1)} GiB`));
    lines.push(renderResidencyPlanLabel("After:", `${plan.afterGiB.toFixed(1)} GiB`));
    lines.push(renderResidencyPlanLabel("Peak:", `${plan.peakGiB.toFixed(1)} GiB`));
    lines.push(...renderPlanStepLines(plan.steps));
    lines.push(...renderPlanDeadlineLines(plan));
    if (plan.storeAppliesToNode === false) {
      lines.push(
        renderResidencyPlanLabel(
          "Note:",
          `the in-flight store state for ${req.node} was not observed by this serving process`,
        ),
      );
    }
  } else {
    lines.push(renderResidencyPlanLabel("Result:", `refused (${plan.reason})`));
    lines.push(renderResidencyPlanLabel("Detail:", plan.detail));
    lines.push(renderResidencyPlanLabel("Workloads:", joinPlanList(plan.workloads)));
    const retry = formatRefusalRetry(plan.retryAfterMs);
    if (retry !== null) {
      lines.push(renderResidencyPlanLabel("Retry in:", retry));
    }
  }
  return `${lines.join("\n")}\n`;
}

type PlanFlagKey = "node" | "to" | "from";

interface MutablePlanFlags {
  json: boolean;
  node: string | undefined;
  to: string;
  from: string | undefined;
  managed: boolean;
}

type PlanFlags = MutablePlanFlags | { exit: number };

function applyPlanArg(args: string[], i: number, flags: MutablePlanFlags): ArgStep {
  const arg = required(args[i]);
  if (arg === "--json") {
    flags.json = true;
    return { consumed: 1 };
  }
  if (arg === "--managed") {
    flags.managed = true;
    return { consumed: 1 };
  }
  if (arg === "-h" || arg === "--help") {
    process.stdout.write(USAGE);
    return { exit: 0 };
  }
  const eq = arg.indexOf("=");
  const flag = eq === -1 ? arg : arg.slice(0, eq);
  if (flag === "--node" || flag === "--to" || flag === "--from") {
    const key = flag.slice(2) as PlanFlagKey;
    if (eq !== -1) {
      flags[key] = arg.slice(eq + 1);
      return { consumed: 1 };
    }
    const next = args[i + 1];
    if (next === undefined) {
      process.stderr.write(`residency plan: ${flag} requires a value\n`);
      return { exit: 1 };
    }
    flags[key] = next;
    return { consumed: 2 };
  }
  process.stderr.write(`residency plan: unknown argument ${arg}\n`);
  return { exit: 1 };
}

function parsePlanArgs(args: string[]): PlanFlags {
  const flags: MutablePlanFlags = {
    json: false,
    node: undefined,
    to: "",
    from: undefined,
    managed: false,
  };
  let i = 0;
  while (i < args.length) {
    const step = applyPlanArg(args, i, flags);
    if ("exit" in step) return step;
    i += step.consumed;
  }
  return flags;
}

type ResidencyProfileMemberView = ResidencyProfilesView["profiles"][number]["workloads"][number];

function formatProfileMember(member: ResidencyProfileMemberView): string {
  const flags: string[] = [member.kind];
  if (member.protected) flags.push("protected");
  if (member.disabled) flags.push("disabled");
  return `${member.workload} [${flags.join(", ")}]`;
}

function formatPinnedMember(member: ResidencyProfilesView["pinned"][number]): string {
  return `${member.workload} [${member.kind}]`;
}

export function renderResidencyProfiles(view: ResidencyProfilesView): string {
  const lines: string[] = [];
  lines.push(renderResidencyPlanLabel("Node:", view.node));
  lines.push(renderResidencyPlanLabel("Opted in:", view.optedIn ? "yes" : "no"));
  if (view.profiles.length === 0) {
    lines.push(renderResidencyPlanLabel("Profiles:", "(none)"));
    lines.push(
      renderResidencyPlanLabel(
        "Hint:",
        "no on-node workload carries the llamactl.io/residency-profiles annotation, so plan/apply-profile --to has no declared targets",
      ),
    );
  } else {
    for (const profile of view.profiles) {
      lines.push(
        renderResidencyPlanLabel(
          `Profile ${profile.profile}:`,
          profile.workloads.map((member) => formatProfileMember(member)).join(", "),
        ),
      );
    }
  }
  lines.push(
    renderResidencyPlanLabel(
      "Pinned:",
      view.pinned.length === 0
        ? "(none)"
        : view.pinned.map((member) => formatPinnedMember(member)).join(", "),
    ),
  );
  if (view.duplicateIds.length > 0) {
    lines.push(`Warning:    duplicate workload names on node: ${view.duplicateIds.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

type ProfilesFlags =
  | { json: boolean; node: string | undefined; managed: boolean }
  | { exit: number };

function parseProfilesArgs(args: string[]): ProfilesFlags {
  let json = false;
  let managed = false;
  let node: string | undefined;
  let i = 0;
  while (i < args.length) {
    const arg = required(args[i]);
    switch (arg) {
      case "--json":
        json = true;
        i += 1;
        continue;
      case "--managed":
        managed = true;
        i += 1;
        continue;
      case "-h":
      case "--help":
        process.stdout.write(USAGE);
        return { exit: 0 };
      case "--node": {
        const value = args[i + 1];
        if (value === undefined) {
          process.stderr.write("residency profiles: --node requires a value\n");
          return { exit: 1 };
        }
        node = value;
        i += 2;
        continue;
      }
    }
    if (arg.startsWith("--node=")) {
      node = arg.slice("--node=".length);
      i += 1;
      continue;
    }
    process.stderr.write(`residency profiles: unknown argument ${arg}\n`);
    return { exit: 1 };
  }
  return { json, node, managed };
}

async function runResidencyProfiles(args: string[], deps: ResidencyDeps): Promise<number> {
  const parsed = parseProfilesArgs(args);
  if ("exit" in parsed) return parsed.exit;
  const node = parsed.node ?? getGlobals().nodeName ?? "";
  if (node === "") {
    process.stderr.write(`residency profiles: --node <name> is required\n${USAGE}`);
    return 1;
  }
  if (node === "all") {
    process.stderr.write("residency profiles: --node all is not supported; name one node\n");
    return 1;
  }
  try {
    const client =
      deps.getNodeClientByName?.(node) ??
      (parsed.managed
        ? getAuthenticatedAgentClientByName(node, getGlobals())
        : getNodeClientByName(node));
    const view = await withNodeQueryDeadline(node, () => client.residencyProfiles.query({ node }));
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(renderResidencyProfiles(view));
    return 0;
  } catch (err) {
    if (parsed.managed) {
      return reportManagedOwnerUnavailable("profiles", node, err, parsed.json);
    }
    process.stderr.write(`residency profiles: ${(err as Error).message}\n`);
    return 1;
  }
}

async function runResidencyPlan(args: string[], deps: ResidencyDeps): Promise<number> {
  const parsed = parsePlanArgs(args);
  if ("exit" in parsed) return parsed.exit;

  const node = parsed.node ?? getGlobals().nodeName ?? "";
  if (node === "") {
    process.stderr.write(`residency plan: --node <name> is required\n${USAGE}`);
    return 1;
  }
  if (node === "all") {
    process.stderr.write("residency plan: --node all is not supported; name one node\n");
    return 1;
  }
  const to = parsed.to;
  if (to === "") {
    process.stderr.write("residency plan: --to <profile> is required\n");
    return 1;
  }
  const from = parsed.from;

  try {
    const client =
      deps.getNodeClientByName?.(node) ??
      (parsed.managed
        ? getAuthenticatedAgentClientByName(node, getGlobals())
        : getNodeClientByName(node));
    const input = { node, to, ...(from !== undefined ? { from } : {}) };
    const plan = await withNodeQueryDeadline(node, () => client.residencyPlan.query(input));
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(renderResidencyPlan({ node, to, from: from ?? null }, plan));
    return 0;
  } catch (err) {
    if (parsed.managed) {
      return reportManagedOwnerUnavailable("plan", node, err, parsed.json);
    }
    process.stderr.write(`residency plan: ${(err as Error).message}\n`);
    return 1;
  }
}

type ApplyProfileMutableFlags = {
  json: boolean;
  node: string | undefined;
  to: string;
  from: string | undefined;
  execute: boolean;
  yes: boolean;
  managed: boolean;
};

type ApplyProfileFlags = ApplyProfileMutableFlags | { exit: number };

function applyProfileArg(args: string[], i: number, flags: ApplyProfileMutableFlags): ArgStep {
  const arg = required(args[i]);
  if (arg === "--json") {
    flags.json = true;
    return { consumed: 1 };
  }
  if (arg === "--execute") {
    flags.execute = true;
    return { consumed: 1 };
  }
  if (arg === "--yes") {
    flags.yes = true;
    return { consumed: 1 };
  }
  if (arg === "--managed") {
    flags.managed = true;
    return { consumed: 1 };
  }
  if (arg === "-h" || arg === "--help") {
    process.stdout.write(USAGE);
    return { exit: 0 };
  }
  const eq = arg.indexOf("=");
  const flag = eq === -1 ? arg : arg.slice(0, eq);
  if (flag === "--node" || flag === "--to" || flag === "--from") {
    const key = flag.slice(2) as "node" | "to" | "from";
    if (eq !== -1) {
      flags[key] = arg.slice(eq + 1);
      return { consumed: 1 };
    }
    const next = args[i + 1];
    if (next === undefined) {
      process.stderr.write(`residency apply-profile: ${flag} requires a value\n`);
      return { exit: 1 };
    }
    flags[key] = next;
    return { consumed: 2 };
  }
  process.stderr.write(`residency apply-profile: unknown argument ${arg}\n`);
  return { exit: 1 };
}

function parseApplyProfileArgs(args: string[]): ApplyProfileFlags {
  const flags: ApplyProfileMutableFlags = {
    json: false,
    node: undefined,
    to: "",
    from: undefined,
    execute: false,
    yes: false,
    managed: false,
  };
  let i = 0;
  while (i < args.length) {
    const step = applyProfileArg(args, i, flags);
    if ("exit" in step) return step;
    i += step.consumed;
  }
  return flags;
}

export function renderResidencyApplyProfile(
  req: { node: string; to: string; from: string | null },
  r: ResidencyApplyProfileView,
): string {
  const lines: string[] = [];
  lines.push(renderResidencyPlanLabel("Node:", req.node));
  lines.push(renderResidencyPlanLabel("Switch:", `${req.from ?? "(current)"} -> ${req.to}`));
  lines.push(
    renderResidencyPlanLabel(
      "Mode:",
      r.dryRun
        ? "dry-run (no starts, stops, loads or store writes)"
        : "execute (stops and starts run)",
    ),
  );
  lines.push(renderResidencyPlanLabel("Outcome:", r.outcome));
  // Part of #519: advisory only; the switch result is unchanged.
  const warnings = [...(r.knobScopeWarnings ?? []), ...(r.inertKnobWarnings ?? [])];
  for (const w of warnings) {
    lines.push(renderResidencyPlanLabel("Warning:", w));
  }
  if (r.operationId !== undefined && r.operationId !== null) {
    lines.push(renderResidencyPlanLabel("Operation:", r.operationId));
  }
  if (r.inFlightOperationId !== undefined && r.inFlightOperationId !== null) {
    lines.push(renderResidencyPlanLabel("InFlight:", r.inFlightOperationId));
  }
  for (const step of r.steps) {
    const detail = step.detail !== undefined ? `; ${step.detail}` : "";
    lines.push(
      renderResidencyPlanLabel(`  ${step.action}:`, `${step.workload} (${step.status}${detail})`),
    );
  }
  return `${lines.join("\n")}\n`;
}

type ResidencyApplyProfileInput = Parameters<NodeClient["residencyApplyProfile"]["mutate"]>[0];

async function callResidencyApplyProfile(
  node: string,
  managed: boolean,
  input: ResidencyApplyProfileInput,
  deps: ResidencyDeps,
): Promise<ResidencyApplyProfileView> {
  const client =
    deps.getNodeClientByName?.(node) ??
    (managed ? getAuthenticatedAgentClientByName(node, getGlobals()) : getNodeClientByName(node));
  const apply = (): Promise<ResidencyApplyProfileView> =>
    managed
      ? client.residencyApplyManagedProfile.mutate({ ...input, version: 1 })
      : client.residencyApplyProfile.mutate(input);
  return input.dryRun === false ? await apply() : await withNodeQueryDeadline(node, apply);
}

function validateApplyProfileArgs(parsed: ApplyProfileMutableFlags): { node: string } | string {
  const resolved = parsed.node ?? getGlobals().nodeName ?? "";
  if (resolved === "") return `residency apply-profile: --node <name> is required\n${USAGE}`;
  if (resolved === "all")
    return "residency apply-profile: --node all is not supported; name one node";
  if (parsed.to === "") return "residency apply-profile: --to <profile> is required";
  if (parsed.execute && !parsed.yes) {
    return "residency apply-profile: refusing --execute without --yes (a profile switch stops and starts workloads)";
  }
  return { node: resolved };
}

// #284 (DF-11): extract non-empty string ids that may be null or absent.
function nonEmptyId(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

// #284 (DF-11): build the operation-id suffix for apply-profile failure output.
function applyProfileIdSuffix(result: ResidencyApplyProfileView, line: string): string {
  const parts: string[] = [];
  const opId = nonEmptyId(result.operationId);
  if (opId !== null) parts.push(`; operation: ${opId}`);
  const flightId =
    nonEmptyId(result.inFlightOperationId) ??
    ("busy" in result ? (result.busy as { operationId?: unknown } | undefined)?.operationId : null);
  const nid = nonEmptyId(flightId);
  if (nid !== null && !line.includes(nid)) parts.push(`; in flight: ${nid}`);
  return parts.join("");
}

// A wet switch that failed on a session-bound victim carries the refusal in the
// failed step's detail rather than a top-level refusal; surface that line. A
// refusal, when present, always takes precedence over a failed step detail.
function applyProfileFailureLine(result: ResidencyApplyProfileView): string {
  if (result.refusal === undefined) {
    for (const step of result.steps) {
      if (step.status === "failed" && step.detail !== undefined) {
        const line = `residency apply-profile: ${result.outcome}: ${step.action} ${step.workload}: ${step.detail}`;
        return line + applyProfileIdSuffix(result, line) + "\n";
      }
    }
  }
  const reason = result.refusal?.reason ?? result.outcome;
  const detail = result.refusal?.detail ?? "";
  const workloads = result.refusal?.workloads;
  const workloadText =
    workloads !== undefined && workloads.length > 0 ? `; workloads: ${workloads.join(", ")}` : "";
  const retry = formatRefusalRetry(result.refusal?.retryAfterMs);
  const retryText = retry === null ? "" : `; retry in ${retry}`;
  const head =
    detail === ""
      ? "residency apply-profile: " + reason
      : "residency apply-profile: " + reason + ": " + detail;
  return (
    head +
    workloadText +
    retryText +
    applyProfileIdSuffix(result, head + workloadText + retryText) +
    "\n"
  );
}

// #284 (DF-11): the managed apply-profile transport refusal payload, shaped key-for-key
// like the MCP tool's so `--json` consumers see one contract on both surfaces.
type ManagedProfileTransportRefusal = Omit<ResidencyApplyProfileView, "outcome" | "refusal"> & {
  outcome: ResidencyApplyProfileView["outcome"] | "unknown";
  refusal: NonNullable<ResidencyApplyProfileView["refusal"]>;
};

function managedProfileTransportRefusal(
  input: ResidencyApplyProfileInput,
  node: string,
  err: unknown,
): ManagedProfileTransportRefusal {
  const unsupported = isMissingProcedure(err);
  const unknown = !unsupported && input.dryRun === false;
  return {
    ok: false,
    outcome: unknown ? "unknown" : "refused",
    dryRun: input.dryRun !== false,
    node,
    to: input.to,
    from: input.from ?? null,
    steps: [],
    deferred: [],
    refusal: unsupported
      ? {
          reason: "ManagedProfileUnavailable",
          detail: "the agent does not support managed profile version 1",
        }
      : {
          reason: unknown ? "ProfileOutcomeUnknown" : "ProfileTransportError",
          detail: "the managed profile result could not be retrieved",
        },
  };
}

// #284 (DF-11): mirror MCP llamactl.residency.applyProfile managed transport refusals (Part of #284).
// JSON consumers get the refusal payload on stdout; text consumers get the same reason and detail
// on stderr, plus the transport cause for anything that is not an old agent's missing procedure.
function reportManagedApplyProfileRefusal(
  input: ResidencyApplyProfileInput,
  node: string,
  err: unknown,
  json: boolean,
): number {
  const refusal = managedProfileTransportRefusal(input, node, err);
  if (json) {
    process.stdout.write(`${JSON.stringify(refusal, null, 2)}\n`);
    return 1;
  }
  const cause = isMissingProcedure(err) ? "" : `: ${(err as Error).message}`;
  process.stderr.write(
    `residency apply-profile: ${refusal.refusal.reason}: ${refusal.refusal.detail}${cause}\n`,
  );
  return 1;
}

function buildApplyProfileInput(
  node: string,
  parsed: ApplyProfileMutableFlags,
): ResidencyApplyProfileInput {
  const from = parsed.from;
  const base = { node, to: parsed.to, ...(from !== undefined ? { from } : {}) };
  return parsed.execute ? { ...base, dryRun: false, confirm: true } : { ...base, dryRun: true };
}

async function runResidencyApplyProfile(args: string[], deps: ResidencyDeps): Promise<number> {
  const parsed = parseApplyProfileArgs(args);
  if ("exit" in parsed) return parsed.exit;

  const target = validateApplyProfileArgs(parsed);
  if (typeof target === "string") {
    process.stderr.write(`${target}\n`);
    return 1;
  }
  const node = target.node;
  const from = parsed.from;
  const input = buildApplyProfileInput(node, parsed);

  try {
    const result = await callResidencyApplyProfile(node, parsed.managed, input, deps);
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ok ? 0 : 1;
    }
    if (!result.ok) {
      process.stderr.write(applyProfileFailureLine(result));
      // Part of #519: advisory only; the refusal or failure result is unchanged.
      for (const w of [...(result.knobScopeWarnings ?? []), ...(result.inertKnobWarnings ?? [])]) {
        process.stderr.write(`residency apply-profile: warning: ${w}\n`);
      }
      return 1;
    }
    process.stdout.write(
      renderResidencyApplyProfile({ node, to: parsed.to, from: from ?? null }, result),
    );
    return 0;
  } catch (err) {
    if (parsed.managed) return reportManagedApplyProfileRefusal(input, node, err, parsed.json);
    process.stderr.write(`residency apply-profile: ${(err as Error).message}\n`);
    return 1;
  }
}

interface CancelOperationFlags {
  operationId: string | undefined;
  yes: boolean;
  dryRun: boolean;
  json: boolean;
  node: string | undefined;
  managed: boolean;
}

function applyCancelOperationArg(args: string[], i: number, flags: CancelOperationFlags): ArgStep {
  const arg = required(args[i]);
  if (arg === "--json") {
    flags.json = true;
    return { consumed: 1 };
  }
  if (arg === "--yes") {
    flags.yes = true;
    return { consumed: 1 };
  }
  if (arg === "--dry-run") {
    flags.dryRun = true;
    return { consumed: 1 };
  }
  if (arg === "--managed") {
    flags.managed = true;
    return { consumed: 1 };
  }
  if (arg === "-h" || arg === "--help") {
    process.stdout.write(USAGE);
    return { exit: 0 };
  }
  if (arg === "--node") {
    const next = args[i + 1];
    if (next === undefined) {
      process.stderr.write("residency cancel-operation: --node requires a value\n");
      return { exit: 1 };
    }
    flags.node = next;
    return { consumed: 2 };
  }
  if (arg.startsWith("--node=")) {
    flags.node = arg.slice("--node=".length);
    return { consumed: 1 };
  }
  if (arg.startsWith("--")) {
    process.stderr.write(`residency cancel-operation: unknown argument ${arg}\n`);
    return { exit: 1 };
  }
  flags.operationId ??= arg;
  return { consumed: 1 };
}

function parseCancelOperationArgs(args: string[]): CancelOperationFlags | { exit: number } {
  const flags: CancelOperationFlags = {
    operationId: undefined,
    yes: false,
    dryRun: false,
    json: false,
    node: undefined,
    managed: false,
  };
  let i = 0;
  while (i < args.length) {
    const step = applyCancelOperationArg(args, i, flags);
    if ("exit" in step) return step;
    i += step.consumed;
  }
  return flags;
}

function cancelOperationUsageError(flags: CancelOperationFlags): string | null {
  if ((flags.operationId ?? "") === "") {
    return `an operation id is required: llamactl residency cancel-operation <operationId> --yes\n${USAGE}`;
  }
  if (!flags.yes && !flags.dryRun) {
    return "refusing without --yes (cancelling aborts an in-flight profile switch at its next step boundary)";
  }
  return null;
}

function renderCancelOperationPreview(
  json: boolean,
  operationId: string,
  result: ResidencyCancelOperationPreviewView,
): number {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    process.stderr.write(`residency cancel-operation: ${result.outcome}: ${result.detail}\n`);
    return 1;
  }
  process.stdout.write(
    `Cancel preview: ${operationId} ${result.outcome}: ${result.detail}\n` +
      "Mode: dry-run (no abort delivered, nothing stopped)\n",
  );
  return 0;
}

async function runCancelOperationDryRun(
  client: NodeClient,
  node: string,
  operationId: string,
  json: boolean,
): Promise<number> {
  const result = await withNodeQueryDeadline(node, () =>
    client.residencyCancelOperationPreview.query({ operationId }),
  );
  return renderCancelOperationPreview(json, operationId, result);
}

function renderCancelOperation(
  json: boolean,
  operationId: string,
  result: ResidencyCancelOperationView,
): number {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    process.stderr.write(`residency cancel-operation: ${result.outcome}: ${result.detail}\n`);
    return 1;
  }
  process.stdout.write(
    `Cancel requested for operation ${operationId}: abort delivered; the profile switch stops before its next step boundary (a step already running completes; check residency status for the recorded outcome)\n`,
  );
  return 0;
}

async function runResidencyCancelOperation(args: string[], deps: ResidencyDeps): Promise<number> {
  const parsed = parseCancelOperationArgs(args);
  if ("exit" in parsed) return parsed.exit;

  const usageError = cancelOperationUsageError(parsed);
  if (usageError !== null) {
    process.stderr.write(`residency cancel-operation: ${usageError}\n`);
    return 1;
  }
  const operationId = parsed.operationId ?? "";

  const node = parsed.node ?? getGlobals().nodeName ?? "";
  if (node === "") {
    process.stderr.write(`residency cancel-operation: --node <name> is required\n${USAGE}`);
    return 1;
  }
  if (node === "all") {
    process.stderr.write(
      "residency cancel-operation: --node all is not supported; name one node\n",
    );
    return 1;
  }

  try {
    const client =
      deps.getNodeClientByName?.(node) ??
      (parsed.managed
        ? getAuthenticatedAgentClientByName(node, getGlobals())
        : getNodeClientByName(node));
    if (parsed.dryRun) {
      return await runCancelOperationDryRun(client, node, operationId, parsed.json);
    }
    const result = await client.residencyCancelOperation.mutate({
      operationId,
      confirm: true,
    });
    return renderCancelOperation(parsed.json, operationId, result);
  } catch (err) {
    if (parsed.managed) {
      return reportManagedOwnerUnavailable("cancel-operation", node, err, parsed.json);
    }
    process.stderr.write(`residency cancel-operation: ${(err as Error).message}\n`);
    return 1;
  }
}

interface ForceUnloadFlags {
  workload: string | undefined;
  reason: string | undefined;
  yes: boolean;
  dryRun: boolean;
  json: boolean;
  node: string | undefined;
  managed: boolean;
}

type ArgStep = { consumed: number } | { exit: number };

function applyForceUnloadArg(
  args: string[],
  i: number,
  flags: ForceUnloadFlags,
  command: string,
): ArgStep {
  const arg = required(args[i]);
  const next = args[i + 1];
  if (arg === "--json") {
    flags.json = true;
    return { consumed: 1 };
  }
  if (arg === "--yes") {
    flags.yes = true;
    return { consumed: 1 };
  }
  if (arg === "--dry-run") {
    flags.dryRun = true;
    return { consumed: 1 };
  }
  if (arg === "-h" || arg === "--help") {
    process.stdout.write(USAGE);
    return { exit: 0 };
  }
  if (arg === "--reason") {
    flags.reason = next ?? "";
    return { consumed: 2 };
  }
  if (arg.startsWith("--reason=")) {
    flags.reason = arg.slice("--reason=".length);
    return { consumed: 1 };
  }
  if (arg === "--node") {
    if (next === undefined) {
      process.stderr.write(`residency ${command}: --node requires a value\n`);
      return { exit: 1 };
    }
    flags.node = next;
    return { consumed: 2 };
  }
  if (arg.startsWith("--node=")) {
    flags.node = arg.slice("--node=".length);
    return { consumed: 1 };
  }
  if (arg === "--managed") {
    flags.managed = true;
    return { consumed: 1 };
  }
  if (arg.startsWith("--")) {
    process.stderr.write(`residency ${command}: unknown argument ${arg}\n`);
    return { exit: 1 };
  }
  flags.workload ??= arg;
  return { consumed: 1 };
}

function parseForceUnloadArgs(
  args: string[],
  command = "force-unload",
): ForceUnloadFlags | { exit: number } {
  const flags: ForceUnloadFlags = {
    workload: undefined,
    reason: undefined,
    yes: false,
    dryRun: false,
    json: false,
    node: undefined,
    managed: false,
  };
  let i = 0;
  while (i < args.length) {
    const step = applyForceUnloadArg(args, i, flags, command);
    if ("exit" in step) return step;
    i += step.consumed;
  }
  return flags;
}

function forceUnloadUsageError(flags: ForceUnloadFlags): string | null {
  const workload = flags.workload ?? "";
  if (workload === "") {
    return `a workload is required: llamactl residency force-unload <workload> --reason <text> --yes\n${USAGE}`;
  }
  const reason = (flags.reason ?? "").trim();
  if (reason === "") {
    return "--reason <text> is required";
  }
  if (reason.length > 200) {
    return "--reason must be at most 200 characters";
  }
  if (!flags.yes && !flags.dryRun) {
    return `refusing without --yes (a forced unload revokes active leases on ${workload})`;
  }
  return null;
}

function renderForceUnload(r: ResidencyForceUnloadView): string {
  if (!r.ok) {
    return `Forced unload refused: ${r.reason}\n`;
  }
  const head =
    `Forced unload: ${r.workload} (kind ${r.kind}, epoch ${String(r.epoch)}, ` +
    `revoked ${String(r.revoked.length)} lease(s), source ${r.source}, reason ${r.reason})`;
  const lines = [head];
  if (r.revoked.length === 0) {
    lines.push("Forced unload: revoked 0 lease(s); no lease audit row written");
  }
  // An agent older than #722 omits releasedSessions from the payload even
  // though the current type always carries it, so check at runtime.
  const released: unknown = r.releasedSessions;
  if (Array.isArray(released) && released.length > 0) {
    lines.push(
      `Forced unload: released ${String(released.length)} session(s): ${released.join(", ")}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function previewIdList(ids: readonly string[]): string {
  return ids.length === 0 ? "none" : ids.join(", ");
}

function renderForceUnloadPreview(
  r: Extract<ResidencyForceUnloadPreviewView, { ok: true }>,
): string {
  const head =
    `Forced unload preview: ${r.workload} (kind ${r.kind}, epoch ${String(r.currentEpoch)}, ` +
    `would revoke ${String(r.wouldRevoke.length)} lease(s), source ${r.source}, reason ${r.reason})`;
  return `${[
    head,
    `Would revoke: ${previewIdList(r.wouldRevoke)}`,
    `Would release: ${previewIdList(r.wouldReleaseSessions)}`,
    "Mode: dry-run (no leases revoked, no sessions released, nothing stopped)",
  ].join("\n")}\n`;
}

async function runForceUnloadDryRun(
  client: NodeClient,
  node: string,
  workload: string,
  reason: string,
  json: boolean,
): Promise<number> {
  const result = await withNodeQueryDeadline(node, () =>
    client.residencyForceUnloadPreview.query({ workload, reason }),
  );
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    process.stderr.write(`residency force-unload: ${result.reason}: ${result.detail}\n`);
    return 1;
  }
  process.stdout.write(renderForceUnloadPreview(result));
  return 0;
}

function renderForceUnloadResult(json: boolean, result: ResidencyForceUnloadView): number {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    process.stderr.write(`residency force-unload: ${result.reason}: ${result.detail}\n`);
    return 1;
  }
  process.stdout.write(renderForceUnload(result));
  return 0;
}

async function runResidencyForceUnload(args: string[], deps: ResidencyDeps): Promise<number> {
  const parsed = parseForceUnloadArgs(args);
  if ("exit" in parsed) return parsed.exit;

  const usageError = forceUnloadUsageError(parsed);
  if (usageError !== null) {
    process.stderr.write(`residency force-unload: ${usageError}\n`);
    return 1;
  }
  const workload = parsed.workload ?? "";
  const reason = (parsed.reason ?? "").trim();

  const node = parsed.node ?? getGlobals().nodeName ?? "";
  if (node === "") {
    process.stderr.write(`residency force-unload: --node <name> is required\n${USAGE}`);
    return 1;
  }
  if (node === "all") {
    process.stderr.write("residency force-unload: --node all is not supported; name one node\n");
    return 1;
  }

  try {
    const client =
      deps.getNodeClientByName?.(node) ??
      (parsed.managed
        ? getAuthenticatedAgentClientByName(node, getGlobals())
        : getNodeClientByName(node));
    if (parsed.dryRun) {
      return await runForceUnloadDryRun(client, node, workload, reason, parsed.json);
    }
    const result = await client.residencyForceUnload.mutate({ workload, reason, confirm: true });
    return renderForceUnloadResult(parsed.json, result);
  } catch (err) {
    if (parsed.managed) {
      return reportManagedOwnerUnavailable("force-unload", node, err, parsed.json);
    }
    process.stderr.write(`residency force-unload: ${(err as Error).message}\n`);
    return 1;
  }
}

type ResolveInferenceHoldView = {
  ok?: boolean;
  outcome?: string;
  workload?: string;
  group?: string;
  holdsDeleted?: number;
  fenceCleared?: boolean;
  auditSeq?: number;
  refusal?: { reason?: string; detail?: string };
  reason?: string;
  detail?: string;
  error?: string;
};

type ResolveInferenceHoldPreviewView = Omit<
  ResolveInferenceHoldView,
  "holdsDeleted" | "fenceCleared" | "auditSeq"
> & {
  wouldDeleteHoldIds?: string[];
  wouldClearFence?: boolean;
};

function resolveInferenceHoldInputExit(
  parsed: ForceUnloadFlags,
  workload: string,
  reason: string,
): number | undefined {
  if (workload === "") {
    process.stderr.write(
      `residency resolve-inference-hold: a workload is required: llamactl residency resolve-inference-hold <workload> --reason <text> --yes\n${USAGE}`,
    );
    return 1;
  }
  if (reason === "") {
    process.stderr.write("residency resolve-inference-hold: --reason <text> is required\n");
    return 1;
  }
  if (reason.length > 500) {
    process.stderr.write(
      "residency resolve-inference-hold: --reason must be at most 500 characters\n",
    );
    return 1;
  }
  if (!parsed.yes && !parsed.dryRun) {
    process.stderr.write(
      `residency resolve-inference-hold: refusing without --yes (inference holds on ${workload} will be deleted after verification)\n`,
    );
    return 1;
  }
  return undefined;
}

function resolveInferenceHoldNodeExit(node: string): number | undefined {
  if (node === "") {
    process.stderr.write(`residency resolve-inference-hold: --node <name> is required\n${USAGE}`);
    return 1;
  }
  if (node === "all") {
    process.stderr.write(
      "residency resolve-inference-hold: --node all is not supported; name one node\n",
    );
    return 1;
  }
  return undefined;
}

function writeResolveInferenceHoldRefusal(
  result: ResolveInferenceHoldPreviewView,
  fallback: string,
): number {
  const outcome = result.outcome;
  const refusalReason =
    result.refusal?.reason ??
    result.reason ??
    (outcome === "not_cleared" || outcome === "would_not_clear" ? outcome : fallback);
  const detail = result.refusal?.detail ?? result.detail ?? result.error ?? "verification failed";
  process.stderr.write(`residency resolve-inference-hold: ${refusalReason}: ${detail}\n`);
  return 1;
}

function writeResolveInferenceHoldResult(
  result: ResolveInferenceHoldView,
  workload: string,
  json: boolean,
): number {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok === true ? 0 : 1;
  }
  if (result.ok !== true) {
    return writeResolveInferenceHoldRefusal(result, "ResolveInferenceHoldFailed");
  }
  const deleted = result.holdsDeleted ?? 0;
  const lines = [
    `Resolved inference hold: ${result.workload ?? workload}`,
    `inference holds deleted ${String(deleted)}`,
  ];
  if (typeof result.auditSeq === "number") lines.push(`audit seq ${String(result.auditSeq)}`);
  if (result.fenceCleared === true) {
    lines.push(`unfenced ${result.group ?? "execution group"}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

function writeResolveInferenceHoldPreview(
  result: ResolveInferenceHoldPreviewView,
  workload: string,
  json: boolean,
): number {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok === true ? 0 : 1;
  }
  if (result.ok !== true) {
    return writeResolveInferenceHoldRefusal(result, "ResolveInferenceHoldPreviewFailed");
  }
  const ids = result.wouldDeleteHoldIds ?? [];
  const group = result.group ?? "execution group";
  process.stdout.write(
    `${[
      `Inference hold resolution preview: ${result.workload ?? workload} (group ${group}, would delete ${String(ids.length)} hold(s))`,
      `Would delete: ${previewIdList(ids)}`,
      `Would unfence: ${result.wouldClearFence === true ? group : "none"}`,
      "Mode: dry-run (no holds deleted, no leases released, no fence cleared, no audit row written)",
    ].join("\n")}\n`,
  );
  return 0;
}

async function runResidencyResolveInferenceHold(
  args: string[],
  deps: ResidencyDeps,
): Promise<number> {
  const parsed = parseForceUnloadArgs(args, "resolve-inference-hold");
  if ("exit" in parsed) return parsed.exit;
  const workload = parsed.workload ?? "";
  const reason = (parsed.reason ?? "").trim();
  const inputExit = resolveInferenceHoldInputExit(parsed, workload, reason);
  if (inputExit !== undefined) return inputExit;
  const node = parsed.node ?? getGlobals().nodeName ?? "";
  const nodeExit = resolveInferenceHoldNodeExit(node);
  if (nodeExit !== undefined) return nodeExit;

  try {
    // --managed reaches the authenticated owner agent whose recovery holds
    // the journal and fence; it never answers from this process.
    const client =
      deps.getNodeClientByName?.(node) ??
      (parsed.managed
        ? getAuthenticatedAgentClientByName(node, getGlobals())
        : getNodeClientByName(node));
    if (parsed.dryRun) {
      const preview = (await withNodeQueryDeadline(node, () =>
        client.residencyResolveInferenceHoldPreview.query({ workload, reason }),
      )) as ResolveInferenceHoldPreviewView;
      return writeResolveInferenceHoldPreview(preview, workload, parsed.json);
    }
    const result = (await client.residencyResolveInferenceHold.mutate({
      workload,
      reason,
      confirm: true,
    })) as ResolveInferenceHoldView;
    return writeResolveInferenceHoldResult(result, workload, parsed.json);
  } catch (err) {
    if (parsed.managed) {
      return reportManagedOwnerUnavailable("resolve-inference-hold", node, err, parsed.json);
    }
    process.stderr.write(`residency resolve-inference-hold: ${(err as Error).message}\n`);
    return 1;
  }
}

interface EvictIdleFlags {
  yes: boolean;
  json: boolean;
  managed: boolean;
  node: string | undefined;
}

function applyEvictIdleArg(args: string[], i: number, flags: EvictIdleFlags): ArgStep {
  const arg = required(args[i]);
  if (arg === "--json") {
    flags.json = true;
    return { consumed: 1 };
  }
  if (arg === "--yes") {
    flags.yes = true;
    return { consumed: 1 };
  }
  if (arg === "--managed") {
    flags.managed = true;
    return { consumed: 1 };
  }
  if (arg === "-h" || arg === "--help") {
    process.stdout.write(USAGE);
    return { exit: 0 };
  }
  if (arg === "--node") {
    const next = args[i + 1];
    if (next === undefined) {
      process.stderr.write("residency evict-idle: --node requires a value\n");
      return { exit: 1 };
    }
    flags.node = next;
    return { consumed: 2 };
  }
  if (arg.startsWith("--node=")) {
    flags.node = arg.slice("--node=".length);
    return { consumed: 1 };
  }
  process.stderr.write(`residency evict-idle: unknown argument ${arg}\n`);
  return { exit: 1 };
}

function parseEvictIdleArgs(args: string[]): EvictIdleFlags | { exit: number } {
  const flags: EvictIdleFlags = { yes: false, json: false, managed: false, node: undefined };
  let i = 0;
  while (i < args.length) {
    const step = applyEvictIdleArg(args, i, flags);
    if ("exit" in step) return step;
    i += step.consumed;
  }
  return flags;
}

function localManifestKind(name: string, dir: string): EvictIdleKind | null {
  try {
    return workloadStore.loadWorkloadByNameAny(name, dir).kind === "ModelHost"
      ? "modelhost"
      : "modelrun";
  } catch {
    return null;
  }
}

function notHeldRow(workload: string, dir: string): EvictIdleRow {
  return {
    workload,
    action: "skipped",
    reason: "NotHeld",
    detail: `no ModelRun or ModelHost manifest named ${workload} in ${dir}; run evict-idle where the controller's store lives`,
  };
}

function renderEvictIdleRow(row: EvictIdleRow, nowMs: number): string {
  const cols = [row.workload];
  if (row.action === "skipped") {
    cols.push("skipped");
    if (row.reason !== undefined) cols.push(row.reason);
    if (row.detail !== undefined) cols.push(row.detail);
    if (typeof row.dueAtMs === "number" && Number.isFinite(row.dueAtMs) && row.dueAtMs > nowMs) {
      cols.push(`due in ${formatMs(row.dueAtMs - nowMs)}`);
    }
  } else {
    cols.push(row.action);
    if (row.kind !== undefined) cols.push(row.kind);
  }
  return `  ${cols.join("  ")}`;
}

function renderEvictIdle(
  dryRun: boolean,
  windowSeconds: number,
  rows: readonly EvictIdleRow[],
  warnings: readonly string[] | undefined,
  nowMs: number,
): string {
  const head = dryRun
    ? `Idle eviction (dry run): window ${String(windowSeconds)}s`
    : `Idle eviction: window ${String(windowSeconds)}s`;
  const lines = [head];
  if (warnings !== undefined) {
    for (const warning of warnings) lines.push(`Warning: ${warning}`);
  }
  if (rows.length === 0) {
    lines.push("  no ready workloads");
  } else {
    for (const row of rows) lines.push(renderEvictIdleRow(row, nowMs));
  }
  return `${lines.join("\n")}\n`;
}

type EvictCandidate = { workload: string; kind: EvictIdleKind };

// Split the dry rows into local targets (a manifest the controller's store can
// hold) and NotHeld rows (no local manifest, so eviction cannot take). The
// display rows keep would-evict rows verbatim and substitute NotHeld.
function classifyEvictRows(
  rows: readonly EvictIdleRow[],
  dir: string,
): { display: EvictIdleRow[]; notHeld: EvictIdleRow[]; candidates: EvictCandidate[] } {
  const display: EvictIdleRow[] = [];
  const notHeld: EvictIdleRow[] = [];
  const candidates: EvictCandidate[] = [];
  for (const row of rows) {
    if (row.action !== "would-evict") {
      display.push(row);
      continue;
    }
    const kind = localManifestKind(row.workload, dir);
    if (kind === null) {
      const skipped = notHeldRow(row.workload, dir);
      notHeld.push(skipped);
      display.push(skipped);
      continue;
    }
    candidates.push({ workload: row.workload, kind });
    display.push(row);
  }
  return { display, notHeld, candidates };
}

function emitEvictView(
  json: boolean,
  dryRun: boolean,
  windowSeconds: number,
  rows: readonly EvictIdleRow[],
  warnings: readonly string[] | undefined,
  nowMs: number,
): void {
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          dryRun,
          windowSeconds,
          rows,
          ...(warnings !== undefined && warnings.length > 0 ? { knobScopeWarnings: warnings } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  process.stdout.write(renderEvictIdle(dryRun, windowSeconds, rows, warnings, nowMs));
}

function stampEvictHolds(
  candidates: readonly EvictCandidate[],
  stampIso: string,
  dir: string,
): string[] {
  const stamped: string[] = [];
  for (const candidate of candidates) {
    if (workloadReconciler.stampIdleEvictionHold(candidate.workload, stampIso, dir) !== null) {
      stamped.push(candidate.workload);
    }
  }
  return stamped;
}

function clearEvictHolds(workloads: readonly string[], dir: string): void {
  for (const workload of workloads) workloadReconciler.clearIdleEvictionHold(workload, dir);
}

// Keep the hold only on rows that came back evicted; a skipped/refused/failed
// stop means the workload still runs, so its stamp is rolled back.
function keepOnlyEvictedHolds(
  candidates: readonly EvictCandidate[],
  rows: readonly EvictIdleRow[],
  dir: string,
): void {
  const byWorkload = new Map(rows.map((row) => [row.workload, row] as const));
  for (const candidate of candidates) {
    if (byWorkload.get(candidate.workload)?.action !== "evicted") {
      workloadReconciler.clearIdleEvictionHold(candidate.workload, dir);
    }
  }
}

async function runWetEvict(
  client: NodeClient,
  node: string,
  dir: string,
  stampIso: string,
  candidates: readonly EvictCandidate[],
  notHeld: readonly EvictIdleRow[],
  json: boolean,
  nowMs: number,
): Promise<number> {
  const stamped = stampEvictHolds(candidates, stampIso, dir);
  let wet: EvictIdleResult;
  try {
    wet = await client.residencyEvictIdle.mutate({
      node,
      targets: candidates.map((candidate) => ({
        workload: candidate.workload,
        kind: candidate.kind,
      })),
    });
  } catch (err) {
    clearEvictHolds(stamped, dir);
    process.stderr.write(`residency evict-idle: ${(err as Error).message}\n`);
    return 1;
  }
  if (!wet.ok) {
    clearEvictHolds(stamped, dir);
    process.stderr.write(`residency evict-idle: ${wet.reason}\n`);
    for (const warning of wet.knobScopeWarnings ?? []) {
      process.stderr.write(`Warning: ${warning}\n`);
    }
    return 1;
  }
  keepOnlyEvictedHolds(candidates, wet.rows, dir);
  emitEvictView(
    json,
    false,
    wet.windowSeconds,
    [...wet.rows, ...notHeld],
    wet.knobScopeWarnings,
    nowMs,
  );
  return wet.rows.some((row) => row.reason === "StopFailed") ? 1 : 0;
}

async function runResidencyEvictIdle(args: string[], deps: ResidencyDeps): Promise<number> {
  const parsed = parseEvictIdleArgs(args);
  if ("exit" in parsed) return parsed.exit;

  const node = parsed.node ?? getGlobals().nodeName ?? "";
  if (node === "") {
    process.stderr.write(`residency evict-idle: --node <name> is required\n${USAGE}`);
    return 1;
  }
  if (node === "all") {
    process.stderr.write("residency evict-idle: --node all is not supported; name one node\n");
    return 1;
  }
  // #284 (DF-11): --managed previews the named owner's dry run and refuses wet
  // runs; it never stamps a hold or answers from this process.
  if (parsed.managed) {
    if (parsed.yes) {
      process.stderr.write(
        "residency evict-idle: --managed is a read-only preview; run evict-idle --yes on the owner node\n",
      );
      return 1;
    }
    return await runManagedEvictIdlePreview(node, parsed, deps);
  }
  const dir = deps.workloadsDir ?? workloadStore.defaultWorkloadsDir();
  const now = deps.now ?? ((): Date => new Date());
  const client = (deps.getNodeClientByName ?? getNodeClientByName)(node);

  let dry: EvictIdleResult;
  try {
    dry = await withNodeQueryDeadline(node, () => client.residencyEvictIdle.mutate({ node }));
  } catch (err) {
    process.stderr.write(`residency evict-idle: ${(err as Error).message}\n`);
    return 1;
  }
  if (!dry.ok) {
    process.stderr.write(`residency evict-idle: ${dry.reason}\n`);
    for (const warning of dry.knobScopeWarnings ?? []) {
      process.stderr.write(`Warning: ${warning}\n`);
    }
    return 1;
  }

  const nowMs = now().getTime();
  const { display, notHeld, candidates } = classifyEvictRows(dry.rows, dir);
  if (!parsed.yes || candidates.length === 0) {
    emitEvictView(parsed.json, true, dry.windowSeconds, display, dry.knobScopeWarnings, nowMs);
    return 0;
  }
  return await runWetEvict(
    client,
    node,
    dir,
    now().toISOString(),
    candidates,
    notHeld,
    parsed.json,
    nowMs,
  );
}

// #284 (DF-11): the managed preview asks the owner for the same { node }-only
// dry run; a local, unpinned or unreachable owner is refused, never answered
// from here, and the owner's rows are emitted verbatim.
async function runManagedEvictIdlePreview(
  node: string,
  parsed: EvictIdleFlags,
  deps: ResidencyDeps,
): Promise<number> {
  const now = deps.now ?? ((): Date => new Date());
  try {
    const client =
      deps.getNodeClientByName?.(node) ?? getAuthenticatedAgentClientByName(node, getGlobals());
    const dry = await withNodeQueryDeadline(node, () => client.residencyEvictIdle.mutate({ node }));
    if (!dry.ok) {
      process.stderr.write(`residency evict-idle: ${dry.reason}\n`);
      for (const warning of dry.knobScopeWarnings ?? []) {
        process.stderr.write(`Warning: ${warning}\n`);
      }
      return 1;
    }
    emitEvictView(
      parsed.json,
      true,
      dry.windowSeconds,
      dry.rows,
      dry.knobScopeWarnings,
      now().getTime(),
    );
    return 0;
  } catch (err) {
    return reportManagedOwnerUnavailable("evict-idle", node, err, parsed.json);
  }
}

interface ReleaseIdleFlags {
  workload: string | undefined;
  json: boolean;
}

function applyReleaseIdleArg(args: string[], i: number, flags: ReleaseIdleFlags): ArgStep {
  const arg = required(args[i]);
  if (arg === "--json") {
    flags.json = true;
    return { consumed: 1 };
  }
  if (arg === "-h" || arg === "--help") {
    process.stdout.write(USAGE);
    return { exit: 0 };
  }
  if (arg.startsWith("--")) {
    process.stderr.write(`residency release-idle: unknown argument ${arg}\n`);
    return { exit: 1 };
  }
  flags.workload ??= arg;
  return { consumed: 1 };
}

function parseReleaseIdleArgs(args: string[]): ReleaseIdleFlags | { exit: number } {
  const flags: ReleaseIdleFlags = { workload: undefined, json: false };
  let i = 0;
  while (i < args.length) {
    const step = applyReleaseIdleArg(args, i, flags);
    if ("exit" in step) return step;
    i += step.consumed;
  }
  return flags;
}

function renderReleaseIdle(workload: string, outcome: "cleared" | "not-held"): string {
  return outcome === "cleared"
    ? `released idle hold on ${workload}\n`
    : `${workload} has no idle hold\n`;
}

function runResidencyReleaseIdle(args: string[], deps: ResidencyDeps): number {
  const parsed = parseReleaseIdleArgs(args);
  if ("exit" in parsed) return parsed.exit;

  const workload = parsed.workload ?? "";
  if (workload === "") {
    process.stderr.write(
      `residency release-idle: a workload is required: llamactl residency release-idle <workload>\n${USAGE}`,
    );
    return 1;
  }
  const dir = deps.workloadsDir ?? workloadStore.defaultWorkloadsDir();
  const outcome = workloadReconciler.clearIdleEvictionHold(workload, dir);
  if (outcome === "missing") {
    process.stderr.write(`residency release-idle: no ModelRun or ModelHost named ${workload}\n`);
    return 1;
  }
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify({ workload, outcome }, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(renderReleaseIdle(workload, outcome));
  return 0;
}

interface ReleaseSessionFlags {
  sessionId: string | undefined;
  force: boolean;
  yes: boolean;
  dryRun: boolean;
  json: boolean;
  node: string | undefined;
  managed: boolean;
}

function applyReleaseSessionArg(args: string[], i: number, flags: ReleaseSessionFlags): ArgStep {
  const arg = required(args[i]);
  const next = args[i + 1];
  if (arg === "--json") {
    flags.json = true;
    return { consumed: 1 };
  }
  if (arg === "--yes") {
    flags.yes = true;
    return { consumed: 1 };
  }
  if (arg === "--dry-run") {
    flags.dryRun = true;
    return { consumed: 1 };
  }
  if (arg === "--force") {
    flags.force = true;
    return { consumed: 1 };
  }
  if (arg === "--managed") {
    flags.managed = true;
    return { consumed: 1 };
  }
  if (arg === "-h" || arg === "--help") {
    process.stdout.write(USAGE);
    return { exit: 0 };
  }
  if (arg === "--node") {
    if (next === undefined) {
      process.stderr.write("residency release-session: --node requires a value\n");
      return { exit: 1 };
    }
    flags.node = next;
    return { consumed: 2 };
  }
  if (arg.startsWith("--node=")) {
    flags.node = arg.slice("--node=".length);
    return { consumed: 1 };
  }
  if (arg.startsWith("--")) {
    process.stderr.write(`residency release-session: unknown argument ${arg}\n`);
    return { exit: 1 };
  }
  flags.sessionId ??= arg;
  return { consumed: 1 };
}

function parseReleaseSessionArgs(args: string[]): ReleaseSessionFlags | { exit: number } {
  const flags: ReleaseSessionFlags = {
    sessionId: undefined,
    force: false,
    yes: false,
    dryRun: false,
    json: false,
    node: undefined,
    managed: false,
  };
  let i = 0;
  while (i < args.length) {
    const step = applyReleaseSessionArg(args, i, flags);
    if ("exit" in step) return step;
    i += step.consumed;
  }
  return flags;
}

function releaseSessionUsageError(flags: ReleaseSessionFlags): string | null {
  const sessionId = flags.sessionId ?? "";
  if (sessionId === "") {
    return `a session id is required: llamactl residency release-session <sessionId> --yes\n${USAGE}`;
  }
  if (flags.dryRun) return null;
  if (!flags.yes) {
    return `refusing without --yes (releasing session ${sessionId} lets its workload be unloaded)`;
  }
  return null;
}

function renderReleaseSession(r: Extract<ResidencyReleaseSessionView, { ok: true }>): string {
  const inFlight = `${String(r.refs)} in-flight request(s)`;
  const forced = r.forced ? ", forced; their leases stay held" : "";
  return `Released session ${r.sessionId} (workload ${r.workload}, ${inFlight}${forced})\n`;
}

async function runReleaseSessionDryRun(
  client: NodeClient,
  node: string,
  sessionId: string,
  force: boolean,
  json: boolean,
): Promise<number> {
  const preview = await withNodeQueryDeadline(node, () =>
    client.residencyReleaseSessionPreview.query({ sessionId, force }),
  );
  if (json) {
    process.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
    return preview.ok ? 0 : 1;
  }
  if (!preview.ok) {
    process.stderr.write(`residency release-session: ${preview.reason}: ${preview.detail}\n`);
    return 1;
  }
  const inFlight = `${String(preview.refs)} in-flight request(s)`;
  const forced = preview.forced ? ", forced; their leases stay held" : "";
  process.stdout.write(
    `Release preview: ${preview.sessionId} (workload ${preview.workload}, ${inFlight}${forced})\n` +
      "Mode: dry-run (no session released, nothing stopped)\n",
  );
  return 0;
}

function releaseSessionClient(node: string, managed: boolean, deps: ResidencyDeps): NodeClient {
  return (
    deps.getNodeClientByName?.(node) ??
    (managed ? getAuthenticatedAgentClientByName(node, getGlobals()) : getNodeClientByName(node))
  );
}

async function runResidencyReleaseSession(args: string[], deps: ResidencyDeps): Promise<number> {
  const parsed = parseReleaseSessionArgs(args);
  if ("exit" in parsed) return parsed.exit;

  const usageError = releaseSessionUsageError(parsed);
  if (usageError !== null) {
    process.stderr.write(`residency release-session: ${usageError}\n`);
    return 1;
  }
  const sessionId = parsed.sessionId ?? "";

  const node = parsed.node ?? getGlobals().nodeName ?? "";
  if (node === "") {
    process.stderr.write(`residency release-session: --node <name> is required\n${USAGE}`);
    return 1;
  }
  if (node === "all") {
    process.stderr.write("residency release-session: --node all is not supported; name one node\n");
    return 1;
  }

  try {
    const client = releaseSessionClient(node, parsed.managed, deps);
    if (parsed.dryRun) {
      return await runReleaseSessionDryRun(client, node, sessionId, parsed.force, parsed.json);
    }
    const result = await client.residencyReleaseSession.mutate({
      sessionId,
      force: parsed.force,
      confirm: true,
    });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ok ? 0 : 1;
    }
    if (!result.ok) {
      process.stderr.write(`residency release-session: ${result.reason}: ${result.detail}\n`);
      return 1;
    }
    process.stdout.write(renderReleaseSession(result));
    return 0;
  } catch (err) {
    if (parsed.managed) {
      return reportManagedOwnerUnavailable("release-session", node, err, parsed.json);
    }
    process.stderr.write(`residency release-session: ${(err as Error).message}\n`);
    return 1;
  }
}

type ResidencyControlAction = "load" | "unload";
type ResidencyControlInput = Parameters<NodeClient["residencyControl"]["mutate"]>[0];

function controlArgs(
  action: ResidencyControlAction,
  args: string[],
): { json: boolean; input: ResidencyControlInput } | string {
  const [workload, ...flags] = args;
  if (workload === undefined || workload.startsWith("-")) return "a workload name is required";
  let node = getGlobals().nodeName ?? "";
  let execute = false;
  let confirm = false;
  let json = false;
  let waitSeconds: number | undefined;
  for (let index = 0; index < flags.length; index++) {
    const flag = flags[index] ?? "";
    switch (flag) {
      case "--node":
        node = flags[++index] ?? "";
        if (node.startsWith("-")) return "--node requires a value";
        break;
      case "--execute":
        execute = true;
        break;
      case "--yes":
        confirm = true;
        break;
      case "--json":
        json = true;
        break;
      case "--wait-seconds":
        waitSeconds = Number(flags[++index]);
        break;
      default:
        return `unknown argument ${flag}`;
    }
  }
  if (node === "") return "--node <name> is required";
  if (node === "all") return "name one managed node";
  if (execute && !confirm) return "--execute requires --yes";
  return controlWait(
    { json, input: { workload, node, action, dryRun: !execute, confirm } },
    waitSeconds,
  );
}

function controlWait(
  parsed: { json: boolean; input: ResidencyControlInput },
  waitSeconds: number | undefined,
): ReturnType<typeof controlArgs> {
  if (waitSeconds === undefined) return parsed;
  if (
    parsed.input.action !== "unload" ||
    !Number.isSafeInteger(waitSeconds) ||
    waitSeconds < 1 ||
    waitSeconds > 60
  ) {
    return "--wait-seconds requires unload and an integer from 1 to 60";
  }
  return { ...parsed, input: { ...parsed.input, drainTimeoutMs: waitSeconds * 1000 } };
}

function isMissingProcedure(error: unknown): boolean {
  const data = typeof error === "object" && error !== null && "data" in error ? error.data : null;
  return typeof data === "object" && data !== null && "code" in data && data.code === "NOT_FOUND";
}

function controlTransportReason(error: unknown): string {
  return isMissingProcedure(error) ? "ManagedControlUnavailable" : "ControlTransportError";
}

// #284 (DF-11): render a non-JSON load/unload refusal. Only a safe-integer
// count > 0 adds a parenthetical; otherwise the line stays byte-identical to
// the plain reason. The wait hint only appears for leases when no drain wait
// was requested, so it never suggests a flag whose wait was already spent.
function controlRefusalLine(
  action: ResidencyControlAction,
  result: { reason: string; activeCount?: number },
  waited: boolean,
): string {
  const count = result.activeCount;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) {
    return `residency ${action}: ${result.reason}`;
  }
  if (result.reason === "LeasesActive") {
    const hint = waited ? "" : "; add --wait-seconds <1-60> to drain them first";
    return `residency ${action}: ${result.reason} (${String(count)} active lease${count === 1 ? "" : "s"}${hint})`;
  }
  if (result.reason === "SessionsActive") {
    return `residency ${action}: ${result.reason} (${String(count)} active session${count === 1 ? "" : "s"})`;
  }
  return `residency ${action}: ${result.reason} (${String(count)} active)`;
}

async function runResidencyControl(
  action: ResidencyControlAction,
  args: string[],
  deps: ResidencyDeps,
): Promise<number> {
  // #284 (DF-11): answer help before parsing invokes global config or dispatch.
  if (args.some((arg) => arg === "-h" || arg === "--help")) {
    process.stdout.write(USAGE);
    return 0;
  }
  const parsed = controlArgs(action, args);
  if (typeof parsed === "string") {
    process.stderr.write(`residency ${action}: ${parsed}\n`);
    return 1;
  }
  const { json, input } = parsed;
  try {
    const client =
      deps.getNodeClientByName?.(input.node) ??
      getAuthenticatedAgentClientByName(input.node, getGlobals());
    const result = input.dryRun
      ? await withNodeQueryDeadline(input.node, () => client.residencyControl.mutate(input))
      : await client.residencyControl.mutate(input);
    if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (result.ok) {
      process.stdout.write(
        `residency ${action} ${result.workload} on ${result.node}: ${result.outcome}\n`,
      );
    } else
      process.stderr.write(
        controlRefusalLine(action, result, input.drainTimeoutMs !== undefined) + "\n",
      );
    return result.ok ? 0 : 1;
  } catch (error) {
    const reason = controlTransportReason(error);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, action, node: input.node, workload: input.workload, reason }, null, 2)}\n`,
      );
    } else process.stderr.write(`residency ${action}: ${reason}\n`);
    return 1;
  }
}

export async function runResidency(args: string[], deps: ResidencyDeps = {}): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined) {
    process.stderr.write(USAGE);
    return 1;
  }
  if (sub === "-h" || sub === "--help") {
    process.stdout.write(USAGE);
    return 0;
  }
  switch (sub) {
    case "status":
      return await runResidencyStatus(rest, deps);
    case "plan":
      return await runResidencyPlan(rest, deps);
    case "profiles":
      return await runResidencyProfiles(rest, deps);
    case "apply-profile":
      return await runResidencyApplyProfile(rest, deps);
    case "load":
    case "unload":
      return await runResidencyControl(sub, rest, deps);
    case "cancel-operation":
      return await runResidencyCancelOperation(rest, deps);
    case "force-unload":
      return await runResidencyForceUnload(rest, deps);
    case "resolve-inference-hold":
      return await runResidencyResolveInferenceHold(rest, deps);
    case "evict-idle":
      return await runResidencyEvictIdle(rest, deps);
    case "release-idle":
      return runResidencyReleaseIdle(rest, deps);
    case "release-session":
      return await runResidencyReleaseSession(rest, deps);
    default:
      process.stderr.write(`Unknown residency subcommand: ${sub}
${USAGE}`);
      return 1;
  }
}
