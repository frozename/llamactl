// DF-05 (#278): operator forced unload — the explicit, audited override that
// drives the lease fence to completion regardless of held leases. It is the
// counterpart of stop-fence.ts: where that refuses a stop while leases are
// held, this revokes them through the fencing drain token, commits the unload
// and then stops the engine. commitUnload revokes before the engine stops, so
// an in-flight request is aborted before its server dies, and the #686 onAudit
// sink persists the entry. Note that core audits only revocations, so an idle
// force-unload (no leases held) writes no lease-audit row; a typed `source`
// column on the audit and an idle-unload audit record are follow-ups.
//
// #520: the same drain also drops the workload's session refcounts — the
// explicit force is the override for the stop fence's SessionsActive
// refusal. forceRelease runs under the drain before commitUnload, and a
// failed stop leaves the sessions dropped, like the revoked leases staying
// revoked.
//
// #520 also adds releaseResidencySession, the per-session explicit release:
// it drops one session binding by id and nothing else — it never drains,
// revokes leases or stops a workload, and a forced release leaves the DF-05
// leases of in-flight requests held, so LeasesActive still fences their stop.

import type { ResidencyLeases } from "@llamactl/core/residency/leases";

import { currentSessionRefcounts, type SessionRefcounts } from "@llamactl/core/residency/sessions";

export const OPERATOR_FORCE_UNLOAD_SOURCE = "operator" as const;

export type ForceUnloadKind = "modelrun" | "modelhost";

export type ForceUnloadStop = () => Promise<{ stopped: boolean; detail?: string }>;

export type ForceUnloadWorkloadOptions = {
  workload: string;
  reason: string;
  kind: ForceUnloadKind | null;
  registry: ResidencyLeases | null;
  stop: ForceUnloadStop;
  sessions?: SessionRefcounts | null;
};

export type ForceUnloadResult =
  | {
      ok: true;
      workload: string;
      kind: ForceUnloadKind;
      epoch: number;
      revoked: string[];
      releasedSessions: string[];
      stopped: true;
      source: typeof OPERATOR_FORCE_UNLOAD_SOURCE;
      reason: string;
    }
  | { ok: false; reason: "Unavailable"; workload: string; detail: string }
  | { ok: false; reason: "UnknownWorkload"; workload: string; detail: string }
  | { ok: false; reason: "DrainInProgress"; workload: string; detail: string }
  | { ok: false; reason: "AlreadyUnloaded"; workload: string; detail: string }
  | {
      ok: false;
      reason: "StopFailed";
      workload: string;
      revoked: string[];
      releasedSessions: string[];
      detail: string;
    };

// The refusal details are hoisted so previewForceUnload below cannot drift
// from what forceUnloadWorkload actually reports. The Unavailable detail stays
// inline in both functions because the runbook doc test pins it inside the
// forceUnloadWorkload body; the preview test pins the two as equal.
const DRAIN_IN_PROGRESS_DETAIL = "a drain is already in progress; retry after it settles";
const ALREADY_UNLOADED_DETAIL = "workload is already unloaded at this epoch";

function unknownWorkloadDetail(workload: string): string {
  return `no ModelRun or ModelHost named ${workload}`;
}

/** Drops the workload's session refcounts under the caller's drain. An
 * explicit `null` skips the release; `undefined` resolves the installed
 * process-wide registry. A throwing registry is reported, never swallowed. */
function forceReleaseSessions(
  sessions: SessionRefcounts | null | undefined,
  workload: string,
): { ok: true; sessions: string[] } | { ok: false; error: string } {
  const registry = sessions === undefined ? currentSessionRefcounts() : sessions;
  if (registry === null) return { ok: true, sessions: [] };
  try {
    return { ok: true, sessions: registry.forceRelease(workload) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export type ReleaseSessionResult =
  | {
      ok: true;
      sessionId: string;
      workload: string;
      refs: number;
      forced: boolean;
      source: typeof OPERATOR_FORCE_UNLOAD_SOURCE;
    }
  | { ok: false; reason: "Unavailable"; sessionId: string; detail: string }
  | { ok: false; reason: "SessionNotFound"; sessionId: string; detail: string }
  | {
      ok: false;
      reason: "SessionInFlight";
      sessionId: string;
      workload: string;
      refs: number;
      detail: string;
    }
  | { ok: false; reason: "SessionsUnknown"; sessionId: string; detail: string };

/** Releases a single session binding by id through the session registry. An
 * explicit `null` resolves typed Unavailable; `undefined` resolves the
 * installed process-wide registry. A throwing registry is reported as
 * SessionsUnknown, never swallowed. The lease registry is never touched. */
export function releaseResidencySession(opts: {
  sessionId: string;
  force?: boolean;
  sessions?: SessionRefcounts | null;
}): ReleaseSessionResult {
  const { sessionId, sessions, force } = opts;
  const registry = sessions === undefined ? currentSessionRefcounts() : sessions;
  if (registry === null) {
    return {
      ok: false,
      reason: "Unavailable",
      sessionId,
      detail: "no session registry installed; nothing to release",
    };
  }
  try {
    if (registry.releaseSession === undefined) {
      return {
        ok: false,
        reason: "Unavailable",
        sessionId,
        detail: "the installed session registry does not support per-session release",
      };
    }
    const result = registry.releaseSession(sessionId, force === true ? { force: true } : undefined);
    if (result.ok) {
      return { ...result, source: OPERATOR_FORCE_UNLOAD_SOURCE };
    }
    if (result.reason === "SessionInFlight") {
      return {
        ok: false,
        reason: "SessionInFlight",
        sessionId: result.sessionId,
        workload: result.workload,
        refs: result.refs,
        detail: `session ${result.sessionId} has ${String(result.refs)} in-flight request(s) on ${result.workload}; retry once they settle or pass force`,
      };
    }
    return {
      ok: false,
      reason: "SessionNotFound",
      sessionId: result.sessionId,
      detail: `no live session ${result.sessionId} (unknown or idled out)`,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      reason: "SessionsUnknown",
      sessionId,
      detail: `session registry could not release ${sessionId} (${msg})`,
    };
  }
}

export type ReleaseSessionPreview = ReleaseSessionResult & { dryRun: true };

/** Reports what releasing one session binding would answer, without dropping
 * the binding. The registry is read through snapshot only. */
export function previewReleaseResidencySession(opts: {
  sessionId: string;
  force?: boolean;
  sessions?: SessionRefcounts | null;
}): ReleaseSessionPreview {
  const { sessionId, sessions, force } = opts;
  const registry = sessions === undefined ? currentSessionRefcounts() : sessions;
  if (registry === null) {
    return {
      ok: false,
      dryRun: true,
      reason: "Unavailable",
      sessionId,
      detail: "no session registry installed; nothing to release",
    };
  }
  try {
    if (registry.releaseSession === undefined) {
      return {
        ok: false,
        dryRun: true,
        reason: "Unavailable",
        sessionId,
        detail: "the installed session registry does not support per-session release",
      };
    }
    if (registry.snapshot === undefined) {
      return {
        ok: false,
        dryRun: true,
        reason: "SessionsUnknown",
        sessionId,
        detail: `session registry could not preview ${sessionId} (no snapshot)`,
      };
    }
    const row = registry.snapshot().sessions.find((s) => s.sessionId === sessionId);
    if (row === undefined) {
      return {
        ok: false,
        dryRun: true,
        reason: "SessionNotFound",
        sessionId,
        detail: `no live session ${sessionId} (unknown or idled out)`,
      };
    }
    if (row.refs > 0 && !force) {
      return {
        ok: false,
        dryRun: true,
        reason: "SessionInFlight",
        sessionId,
        workload: row.workload,
        refs: row.refs,
        detail: `session ${sessionId} has ${String(row.refs)} in-flight request(s) on ${row.workload}; retry once they settle or pass force`,
      };
    }
    return {
      ok: true,
      dryRun: true,
      sessionId,
      workload: row.workload,
      refs: row.refs,
      forced: row.refs > 0,
      source: OPERATOR_FORCE_UNLOAD_SOURCE,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      dryRun: true,
      reason: "SessionsUnknown",
      sessionId,
      detail: `session registry could not release ${sessionId} (${msg})`,
    };
  }
}

export async function forceUnloadWorkload(
  opts: ForceUnloadWorkloadOptions,
): Promise<ForceUnloadResult> {
  const { workload, reason, kind, registry, stop } = opts;

  if (registry === null) {
    return {
      ok: false,
      reason: "Unavailable",
      workload,
      detail: "no residency lease registry installed; nothing to fence",
    };
  }

  if (kind === null) {
    return {
      ok: false,
      reason: "UnknownWorkload",
      workload,
      detail: unknownWorkloadDetail(workload),
    };
  }

  const d = registry.beginDrain(workload);
  if (!d.ok) {
    if (d.reason === "AlreadyDraining") {
      return {
        ok: false,
        reason: "DrainInProgress",
        workload,
        detail: DRAIN_IN_PROGRESS_DETAIL,
      };
    }
    return {
      ok: false,
      reason: "AlreadyUnloaded",
      workload,
      detail: ALREADY_UNLOADED_DETAIL,
    };
  }

  const released = forceReleaseSessions(opts.sessions, workload);
  if (!released.ok) {
    registry.cancelDrain(d.token);
    return {
      ok: false,
      reason: "Unavailable",
      workload,
      detail: `session registry could not release ${workload} (${released.error}); nothing was unloaded or stopped`,
    };
  }
  const releasedSessions = released.sessions;

  const c = registry.commitUnload(d.token, { force: true, reason: `operator: ${reason}` });
  if (!c.ok) {
    // Unreachable in-tick: nothing between beginDrain and commitUnload
    // yields, so the drain token cannot go stale. Kept as a guard —
    // cancelDrain is then a no-op that releases nothing it does not own;
    // the engine is not stopped.
    registry.cancelDrain(d.token);
    return {
      ok: false,
      reason: "DrainInProgress",
      workload,
      detail: "commitUnload refused a stale drain token; nothing was unloaded or stopped",
    };
  }

  let stopped = false;
  let detail: string | undefined;
  try {
    const r = await stop();
    stopped = r.stopped;
    detail = r.detail;
  } catch (e) {
    stopped = false;
    detail = e instanceof Error ? e.message : String(e);
  }

  if (stopped) {
    return {
      ok: true,
      workload,
      kind,
      epoch: d.token.epoch,
      revoked: c.revoked,
      releasedSessions,
      stopped: true,
      source: OPERATOR_FORCE_UNLOAD_SOURCE,
      reason,
    };
  }

  // The stop failed or was unverified: the engine may still be serving, so
  // reopen admission at the committed epoch. The revoked leases and the
  // released sessions stay released.
  registry.reopen(d.token);
  return {
    ok: false,
    reason: "StopFailed",
    workload,
    revoked: c.revoked,
    releasedSessions,
    detail: detail ?? "stop not verified",
  };
}

// #284: previewForceUnload is the read-only twin of forceUnloadWorkload, for
// the MCP, CLI and tRPC dry runs: same checks in the same order, no beginDrain,
// commitUnload, cancelDrain, reopen, acquire, forceRelease, releaseSession or
// checkUnload. It reports the same reason and detail for the Unavailable,
// UnknownWorkload, DrainInProgress and AlreadyUnloaded refusals, and its own
// conditional wording for a session registry that cannot list sessions. It
// cannot predict a forceRelease or stop failure, because it never calls either.

export type ForceUnloadPreviewOptions = Omit<ForceUnloadWorkloadOptions, "stop">;

export type ForceUnloadPreview =
  | {
      ok: true;
      dryRun: true;
      workload: string;
      kind: ForceUnloadKind;
      currentEpoch: number;
      wouldRevoke: string[];
      wouldReleaseSessions: string[];
      source: typeof OPERATOR_FORCE_UNLOAD_SOURCE;
      reason: string;
    }
  | {
      ok: false;
      dryRun: true;
      reason: "Unavailable" | "UnknownWorkload" | "DrainInProgress" | "AlreadyUnloaded";
      workload: string;
      detail: string;
    };

/** Reports what a force unload would do, without doing any of it. The lease
 * registry is read through snapshot only, and the session registry only
 * through activeSessions, so a dry run never fences, releases or stops. */
export function previewForceUnload(opts: ForceUnloadPreviewOptions): ForceUnloadPreview {
  const { workload, reason, kind, registry } = opts;

  if (registry === null) {
    return {
      ok: false,
      dryRun: true,
      reason: "Unavailable",
      workload,
      detail: "no residency lease registry installed; nothing to fence",
    };
  }

  if (kind === null) {
    return {
      ok: false,
      dryRun: true,
      reason: "UnknownWorkload",
      workload,
      detail: unknownWorkloadDetail(workload),
    };
  }

  const snap = registry.snapshot(workload);
  if (snap.phase === "draining") {
    return {
      ok: false,
      dryRun: true,
      reason: "DrainInProgress",
      workload,
      detail: DRAIN_IN_PROGRESS_DETAIL,
    };
  }
  if (snap.phase === "unloaded") {
    return {
      ok: false,
      dryRun: true,
      reason: "AlreadyUnloaded",
      workload,
      detail: ALREADY_UNLOADED_DETAIL,
    };
  }

  let wouldReleaseSessions: string[] = [];
  const sessions = opts.sessions === undefined ? currentSessionRefcounts() : opts.sessions;
  if (sessions !== null) {
    try {
      wouldReleaseSessions = sessions.activeSessions(workload);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        ok: false,
        dryRun: true,
        reason: "Unavailable",
        workload,
        detail: `session registry could not list sessions for ${workload} (${msg}); nothing would be unloaded or stopped`,
      };
    }
  }

  return {
    ok: true,
    dryRun: true,
    workload,
    kind,
    currentEpoch: snap.epoch,
    wouldRevoke: [...snap.active],
    wouldReleaseSessions,
    source: OPERATOR_FORCE_UNLOAD_SOURCE,
    reason,
  };
}
