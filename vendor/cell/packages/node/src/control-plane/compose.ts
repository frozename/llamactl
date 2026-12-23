import type { AdmissionPoolAccounting } from "../admission-gates.js";
import type { LeaseEvent } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { ControlPlane, ControlPlaneDependencies, ControlResult } from "./types.js";

import { createScheduler } from "../admission-scheduler.js";
import { createAdmissionWithStore } from "../admission-service.js";
import { acquireHandler, createExecIssuer } from "./acquire.js";
import { createAuth, internalError } from "./auth.js";
import { createEventWake, eventsHandler } from "./events.js";
import { createLifecycle, leaseHandlers, preemptHandler } from "./leases.js";
import { createCatalogue, offerDrainHandlers } from "./offer-drain.js";

function positiveInt(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new TypeError("Invalid control-plane interval or page size");
  return value;
}

type Operations = {
  track<T>(work: Promise<T>): Promise<T>;
  wrap<R, T>(
    handler: (request: R) => Promise<ControlResult<T>>,
  ): (request: R) => Promise<ControlResult<T>>;
  close(wake: () => void): Promise<void>;
};

function operations(closed: AbortController): Operations {
  const pending = new Set<Promise<unknown>>();
  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    return work.finally(() => {
      pending.delete(work);
    });
  }

  function wrap<R, T>(handler: (request: R) => Promise<ControlResult<T>>): typeof handler {
    return (request) =>
      closed.signal.aborted ? Promise.resolve(internalError()) : track(handler(request));
  }

  let closing: Promise<void> | undefined;
  async function settle(): Promise<void> {
    while (pending.size > 0) await Promise.allSettled(pending);
  }
  function close(wake: () => void): Promise<void> {
    if (closing !== undefined) return closing;
    closed.abort();
    wake();
    closing = settle();
    return closing;
  }

  return { track, wrap, close };
}

function poolAccounting(
  { pool, poolTotals }: ControlPlaneDependencies["admission"],
  store: LeaseStore,
): () => Pick<AdmissionPoolAccounting, "pool" | "grantedCpuPct"> {
  const { memGiB, cpuQuotaPct, slots: total } = poolTotals;
  return () => {
    const usage = store.activePoolUsage(pool);
    return {
      pool: { memGiB, usedGiB: usage.memGiB, cpuQuotaPct, slots: { total, used: usage.slots } },
      grantedCpuPct: usage.cpuPct,
    };
  };
}

type Prepared = {
  now: () => number;
  closed: AbortController;
  unconfirmedGraceS: number;
  eventOptions: Parameters<typeof eventsHandler>[2];
  catalogue: ReturnType<typeof createCatalogue>;
  issuer: ReturnType<typeof createExecIssuer>;
};

export function prepareControlPlane(deps: ControlPlaneDependencies): Prepared {
  const wall = (): number => Date.now() / 1000;
  const clock = deps.epochSeconds ?? wall;
  const now = deps.epochSeconds ?? ((): number => Math.floor(wall()));
  const closed = new AbortController();
  const unconfirmedGraceS = positiveInt(deps.unconfirmedGraceS ?? 60);
  const eventOptions = {
    node: deps.node,
    clock,
    pageSize: positiveInt(deps.eventPageSize ?? 64),
    pollMs: positiveInt(deps.pollMs ?? 250),
    ...(deps.maxStreamS === undefined ? {} : { maxStreamS: positiveInt(deps.maxStreamS) }),
    wake: createEventWake(),
    closed: closed.signal,
  };
  const catalogue = createCatalogue(deps, closed.signal);
  const issuer = createExecIssuer(deps, catalogue.get());
  return { now, closed, unconfirmedGraceS, eventOptions, catalogue, issuer };
}

export function createControlPlaneWithStore(
  deps: ControlPlaneDependencies,
  store: LeaseStore,
  prepared = prepareControlPlane(deps),
): { plane: ControlPlane; transitions: (events: LeaseEvent[]) => void } {
  const { now, closed, unconfirmedGraceS, eventOptions, catalogue, issuer } = prepared;
  const accounting = poolAccounting(deps.admission, store);
  const pending = operations(closed);
  const notify = (): void => {
    eventOptions.wake.wake();
    admission.wake();
  };
  const lifecycle = createLifecycle(store, deps.units, notify, unconfirmedGraceS);
  function transitions(events: LeaseEvent[]): void {
    if (events.length > 0 && !closed.signal.aborted) {
      // The transaction has committed already. Retry unconfirmed cleanup on sweep.
      void pending.track(lifecycle.transitions(events)).catch(() => undefined);
    }
  }
  const admission = createAdmissionWithStore(
    {
      ...deps.admission,
      databasePath: deps.databasePath,
      catalogue: catalogue.get.bind(catalogue),
      snapshot: () => ({
        ...accounting(),
        unmeasuredCommitmentsGiB: deps.admission.unmeasuredCommitmentsGiB?.() ?? 0,
      }),
      activeLeaseCount: store.activeLeaseCount.bind(store),
      scheduler: deps.admission.scheduler ?? createScheduler(eventOptions.pollMs),
    },
    store,
    transitions,
  );
  const auth = createAuth(deps, now);
  const wake = (): void => {
    if (closed.signal.aborted) return;
    let current;
    try {
      current = catalogue.get();
    } catch {
      // Let each waiting request handle a failing provider through its normal reply path.
      admission.wake();
      return;
    }
    if (!current.enabled) admission.refuseQueued("SandboxDisabled");
    else if (current.draining) admission.refuseQueued("Draining");
    else admission.wake();
  };
  const { offer, drain } = offerDrainHandlers(
    auth,
    deps,
    catalogue,
    (draining) => {
      if (draining) {
        admission.refuseQueued(catalogue.get().enabled ? "Draining" : "SandboxDisabled");
      } else {
        admission.wake();
      }
    },
    () => accounting().pool,
  );
  const { renew, release, list } = leaseHandlers(auth, store, deps.node, lifecycle, issuer);
  const plane: ControlPlane = {
    offer: pending.wrap(offer),
    acquire: pending.wrap(
      acquireHandler(auth, { deps, admission, store, lifecycle, issuer, now, notify }),
    ),
    renew: pending.wrap(renew),
    release: pending.wrap(release),
    list: pending.wrap(list),
    events: pending.wrap(eventsHandler(auth, store, eventOptions)),
    drain: pending.wrap(drain),
    preempt: pending.wrap(preemptHandler(store, lifecycle)),
    wake,
    sweep: (): Promise<void> => {
      if (closed.signal.aborted) return Promise.resolve();
      const swept = pending.track(lifecycle.sweep());
      wake();
      return swept;
    },
    close: () => pending.close(admission.wake),
  };
  return { plane, transitions };
}
