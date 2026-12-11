import type { DataPlaneVerb } from "@cell/contract";

import type {
  DataPlaneLease,
  DataPlaneLeaseStore,
  DataPlaneOperation,
} from "../data-plane/types.js";
import type { LeaseEvent, StoredLease } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { Activities } from "./activities.js";
import type { RuntimeRegistry } from "./runtime-registry.js";
import type { NodeServiceDependencies } from "./types.js";

const implemented: ReadonlySet<DataPlaneVerb> = new Set([
  "hello",
  "version",
  "probe",
  "sync-plan",
  "sync-apply",
  "prepare",
  "exec",
  "run",
  "gc",
]);

function unavailable(
  lease: { id: string; requiresReady: boolean; exclusive: boolean },
  registry: RuntimeRegistry,
  activities: Activities,
): boolean {
  const { id, requiresReady, exclusive } = lease;
  const runtime = registry.get(id);
  if (
    exclusive &&
    (runtime === undefined ||
      runtime.isRetired() ||
      activities.hasExclusive(id) ||
      runtime.isBusy())
  )
    return true;
  return requiresReady && runtime?.isReady() !== true;
}

function describe(
  deps: NodeServiceDependencies,
  row: StoredLease | null,
  registry: RuntimeRegistry,
): DataPlaneLease | undefined {
  if (row?.admission === undefined || row.grant === null) return undefined;
  const {
    id,
    client,
    kind,
    class: classId,
    state,
    grant,
    admission: { flavour },
  } = row;
  const config = deps.describeDataPlane(flavour, classId);
  const runtime = registry.get(id);
  return {
    ...config,
    id,
    client,
    node: deps.node,
    kind,
    classId,
    state,
    flavour,
    expiresAt: row.expiresAtS,
    workspaceKey: grant.workspaceKey,
    limits: grant.limits,
    liveVerbs: grant.execVerbs ?? [],
    implementedVerbs: config.implementedVerbs.filter(
      (verb) => implemented.has(verb) && (verb !== "prepare" || runtime?.canPrepare() === true),
    ),
    canServe: runtime !== undefined && !runtime.isRetired(),
  };
}

export function createLeaseStoreAdapter(
  deps: NodeServiceDependencies,
  store: LeaseStore,
  registry: RuntimeRegistry,
  activities: Activities,
  transitions: (events: LeaseEvent[]) => void,
  closing: AbortSignal,
): DataPlaneLeaseStore {
  function begin(
    operation: DataPlaneOperation,
    check: Parameters<DataPlaneLeaseStore["begin"]>[1],
  ): ReturnType<DataPlaneLeaseStore["begin"]> {
    if (closing.aborted) return { ok: false, code: "unavailable" };
    const {
      leaseId: id,
      clientId: client,
      exclusive,
      requiresReadyWorkspace: requiresReady,
      execId,
    } = operation;
    const idleNeutral = operation.idleNeutral === true;
    const admitted = store.activity.admit({
      id,
      client,
      idleNeutral,
      requiresReady,
      ...(execId === undefined ? {} : { execId }),
      check: (lease) => check(describe(deps, lease, registry)),
      conflict: () => unavailable({ id, requiresReady, exclusive }, registry, activities),
    });
    if (!admitted.ok) {
      transitions(admitted.transitions);
      return { ok: false, code: admitted.code };
    }
    const activity = activities.begin(id, exclusive);
    transitions(admitted.transitions);
    return {
      ok: true,
      signal: activity.signal,
      finish(refreshIdle): "preempted" | "lease_invalid" | undefined {
        activity.finish();
        const { terminal, transitions: events } = store.activity.release(
          id,
          client,
          refreshIdle,
          idleNeutral,
        );
        transitions(events);
        return terminal;
      },
    };
  }
  return {
    lookup: (id): DataPlaneLease | undefined =>
      closing.aborted ? undefined : describe(deps, store.lookupLease(id), registry),
    begin,
  };
}
