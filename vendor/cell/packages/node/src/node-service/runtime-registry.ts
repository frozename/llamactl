import type { Flavour, SandboxKind } from "@cell/contract";
import type { IsolationBackend, LeaseState, PrepareNetwork } from "@cell/executor";

import { LeaseRuntime, TupleLocks } from "@cell/executor";
import { randomBytes } from "node:crypto";

import type { ControlUnitLease, ControlUnits } from "../control-plane/types.js";
import type { StoredLease } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { NodeServiceDependencies } from "./types.js";

import { isCredentialValue } from "../credentials.js";
import { createWorkspacePublisher } from "../workspace-state.js";

export function canProvision(kind: SandboxKind): boolean {
  return kind === "check" || kind === "build" || kind === "eval" || kind === "macos-ui";
}

type Termination = Parameters<ControlUnits["terminate"]>[1];
type Stopped = Awaited<ReturnType<ControlUnits["terminate"]>>;
type Entry = { runtime: LeaseRuntime; retire?: string };
type AbortActivities = (id: string, reason: "preempted" | "lease_invalid") => void;

export function resolveLeaseBackend(
  deps: NodeServiceDependencies,
  lease: StoredLease,
): IsolationBackend | undefined {
  const { admission } = lease;
  return admission === undefined ? undefined : deps.resolveBackend(admission.flavour, lease.class);
}

export class RuntimeRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly locks = new TupleLocks();
  private readonly publish: ReturnType<typeof createWorkspacePublisher>;

  private readonly deps: NodeServiceDependencies;
  private readonly store: LeaseStore;
  private readonly unconfirmed: ReadonlySet<string>;
  private readonly abort: AbortActivities;

  constructor(
    deps: NodeServiceDependencies,
    store: LeaseStore,
    unconfirmed: ReadonlySet<string>,
    abort: AbortActivities,
  ) {
    this.deps = deps;
    this.store = store;
    this.unconfirmed = unconfirmed;
    this.abort = abort;
    this.publish = createWorkspacePublisher(store);
  }

  get(id: string): LeaseRuntime | undefined {
    return this.entries.get(id)?.runtime;
  }

  private state(id: string): LeaseState {
    const row = this.store.lookupLease(id);
    return row === null
      ? { state: "expired", expiresAt: 0 }
      : {
          state: row.state,
          expiresAt: row.expiresAtS * 1000,
        };
  }

  private prepareNetwork(flavour: Flavour, classId: string): PrepareNetwork {
    return this.deps.describeDataPlane(flavour, classId).prepareNetwork === "registry" &&
      this.deps.admission.catalogue().classes.find((item) => item.id === classId)?.network
        .prepare === "registry"
      ? "registry"
      : "none";
  }

  private async start(lease: ControlUnitLease): ReturnType<ControlUnits["start"]> {
    const { leaseId, kind, limits, flavour, class: classId } = lease;
    const backend = this.deps.resolveBackend(flavour, classId);
    if (
      !canProvision(kind) ||
      backend?.createWorkspace === undefined ||
      backend.createLease === undefined
    ) {
      return { ok: false } as const;
    }
    const options = this.deps.runtimeOptions?.(lease);
    let workspaceRoot;
    // A failed mkdir is not proof that a pre-existing tree belongs to this grant.
    this.store.workspaceGc.setOwned(leaseId, false);
    try {
      workspaceRoot = await backend.createWorkspace(leaseId);
    } catch {
      return { ok: false } as const;
    }
    this.store.workspaceGc.setOwned(leaseId, true);
    const entry: Entry = {
      runtime: new LeaseRuntime({
        ...options,
        backend,
        leaseId,
        workspaceRoot,
        kind,
        limits,
        workspace: { origin: "fresh" },
        dependencyCache: {
          client: lease.client,
          store: this.store.dependencyCache,
          locks: this.locks,
          prepareNetwork: this.prepareNetwork(flavour, classId),
        },
        publish: this.publish,
        beforeMutation: this.store.markWorkspaceUnready.bind(this.store),
        leaseState: () => this.state(leaseId),
        now: (): number =>
          this.deps.epochSeconds === undefined ? Date.now() : this.deps.epochSeconds() * 1000,
        nextId: (): string => randomBytes(16).toString("hex"),
        allowedEnv: this.deps.allowedEnv,
        isCredentialValue,
        onRetire: (reason): void => {
          entry.retire = reason;
        },
      }),
    };
    this.entries.set(leaseId, entry);
    const started = await entry.runtime.start();
    return { ok: started.ok };
  }

  private async terminate(id: string, reason: Termination): ReturnType<ControlUnits["terminate"]> {
    const entry = this.entries.get(id);
    const stopping = entry?.runtime.terminate(reason);
    this.abort(id, reason === "preempted" ? "preempted" : "lease_invalid");
    await stopping;
    if (entry === undefined) return { cleaned: !this.unconfirmed.has(id) };
    const cleaned = !entry.runtime.isCleanupUnproven();
    if (cleaned) {
      // Unit removal alone cannot resolve a retired slot's unproven prepare work.
      if (entry.retire === undefined) this.store.dependencyCache.retention.clearLeasePins(id);
      this.entries.delete(id);
    }
    return { cleaned, ...(entry.retire === undefined ? {} : { retire: entry.retire }) };
  }

  readonly units: ControlUnits = {
    start: (lease) => this.start(lease),
    terminate: (id, reason) => this.terminate(id, reason),
  };

  async close(): Promise<(Stopped & { id: string })[]> {
    return await Promise.all(
      [...this.entries.keys()].map(async (id) => {
        const stopped = await this.terminate(id, "released").catch(() => ({ cleaned: false }));
        return { id, ...stopped };
      }),
    );
  }
}
