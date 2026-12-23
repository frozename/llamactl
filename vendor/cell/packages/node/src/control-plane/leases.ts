import {
  type Lease,
  LeaseIdSchema,
  LeaseSchema,
  ListRequestSchema,
  ListResponseSchema,
  ReleaseRequestSchema,
  RenewRequestSchema,
  RenewResponseSchema,
} from "@cell/contract";

import type { LeaseEvent, StoredLease } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { ExecIssuer } from "./acquire.js";
import type { ControlPlane, ControlUnitLease, ControlUnits } from "./types.js";

import { badRequest, type ControlAuth, forbidden, internalError, reply } from "./auth.js";

export function renderLease(node: string, lease: StoredLease): Lease | undefined {
  const { grant, admission } = lease;
  if (grant === null || admission === undefined) return undefined;
  return LeaseSchema.parse({
    leaseId: lease.id,
    node,
    client: lease.client,
    kind: lease.kind,
    class: lease.class,
    flavour: admission.flavour,
    tag: grant.tag,
    workspaceKey: grant.workspaceKey,
    limits: grant.limits,
    createdAt: lease.createdAtS,
    expiresAt: lease.expiresAtS,
    preemptible: admission.preemptible,
    state: lease.state,
  });
}

type Termination = Parameters<ControlUnits["terminate"]>[1];
type Started = Awaited<ReturnType<ControlUnits["start"]>>;
const failedStart = { ok: false } as const;

const reasons = { release: "released", preempt: "preempted", expire: "expired" } as const;

async function terminate(
  store: LeaseStore,
  units: ControlUnits,
  lease: StoredLease,
  reason: Termination,
  starting: Promise<Started> | undefined,
): Promise<void> {
  const started = await starting;
  const retired = started?.ok === false ? started.retire : undefined;
  // Keep cleanup-pending on an unconfirmed stop, including a rejected embedder call.
  const stopped = await Promise.resolve()
    .then(() => units.terminate(lease.id, reason))
    .catch(() => ({ cleaned: false }) as const);
  const retire = ("retire" in stopped ? stopped.retire : undefined) ?? retired;
  if (retire !== undefined) store.retireSlot(lease.pool, lease.slot, retire);
  if (stopped.cleaned) store.markCleaned(lease.id);
}

export type Lifecycle = {
  transitions(events: LeaseEvent[]): Promise<void>;
  start(lease: ControlUnitLease): Promise<Started>;
  finished(id: string): void;
  waitForStart(id: string, client: string): Promise<Started> | undefined;
  sweep(): Promise<void>;
};

export function createLifecycle(
  store: LeaseStore,
  units: ControlUnits,
  notify: () => void,
  unconfirmedGraceS: number,
): Lifecycle {
  const starting = new Map<string, Promise<Started>>();
  const stopping = new Map<string, Promise<void>>();

  function stop(lease: StoredLease, reason: Termination): Promise<void> {
    const pending = stopping.get(lease.id);
    if (pending !== undefined) return pending;
    const work = terminate(store, units, lease, reason, starting.get(lease.id))
      // A bookkeeping failure leaves cleanup pending for sweep, not an ambiguous lease reply.
      .catch(() => undefined)
      .finally(() => {
        stopping.delete(lease.id);
        notify();
      });
    stopping.set(lease.id, work);
    return work;
  }

  async function transitions(events: LeaseEvent[]): Promise<void> {
    if (events.length > 0) notify();
    const pending = events.flatMap((event) => {
      if (event.kind !== "release" && event.kind !== "preempt" && event.kind !== "expire")
        return [];
      const lease = store.lookupLease(event.leaseId);
      return lease === null ? [] : [stop(lease, reasons[event.kind])];
    });
    await Promise.all(pending);
  }

  function start(lease: ControlUnitLease): Promise<Started> {
    // The outbox can publish a grant before the call returns. Do not launch a unit already released.
    const work = Promise.resolve()
      .then(() => {
        return store.lookupLease(lease.leaseId)?.state === "active"
          ? units.start(lease)
          : failedStart;
      })
      .catch(() => failedStart);
    starting.set(lease.leaseId, work);
    return work;
  }

  function finished(id: string): void {
    starting.delete(id);
  }

  async function sweep(): Promise<void> {
    const expired = transitions(store.sweepDue(unconfirmedGraceS).transitions);
    const pending = store
      .pendingCleanup()
      .flatMap((lease) => (lease.state === "active" ? [] : [stop(lease, lease.state)]));
    await Promise.all([expired, ...pending]);
  }

  function waitForStart(id: string, client: string): Promise<Started> | undefined {
    const pending = starting.get(id);
    return pending !== undefined && store.lookupLease(id)?.client === client ? pending : undefined;
  }

  return { transitions, start, finished, sweep, waitForStart };
}

export function preemptHandler(store: LeaseStore, lifecycle: Lifecycle): ControlPlane["preempt"] {
  return async (leaseId) => {
    if (!LeaseIdSchema.safeParse(leaseId).success) return badRequest();
    let preemption;
    try {
      preemption = store.preemptEligible(leaseId);
    } catch {
      return internalError();
    }
    // The committed reply does not depend on cleanup: a failed or interrupted stop retries
    // under the cleanup-pending fence and sweep.
    await lifecycle.transitions(preemption.transitions).catch(() => undefined);
    return reply({ preempted: preemption.outcome === "preempted", state: preemption.state });
  };
}

export function leaseHandlers(
  auth: ControlAuth,
  store: LeaseStore,
  node: string,
  lifecycle: Lifecycle,
  issuer: ExecIssuer,
): Pick<ControlPlane, "renew" | "release" | "list"> {
  return {
    renew: auth.client("sandbox.renew", RenewRequestSchema, async ({ leaseId, ttlS }, claims) => {
      // §3.2: "Looking up another client's lease is indistinguishable from looking up a nonexistent lease."
      const starting = lifecycle.waitForStart(leaseId, claims.client);
      if (starting !== undefined) await starting;
      let execToken: string | undefined;
      // §3.3: "A successful renewal always mints a replacement exec token ... and returns it
      // atomically with the lease expiry, even if that expiry did not move."
      const renewed = store.renew(leaseId, claims.client, ttlS, (lease, now) => {
        const minted = issuer.mint(lease, now);
        execToken = minted.execToken;
        return minted.verbs;
      });
      await lifecycle.transitions(renewed.transitions);
      if (renewed.kind !== "renewed") {
        return reply({ ok: false, reason: renewed.kind === "expired" ? "Expired" : "Unknown" });
      }
      return reply(
        RenewResponseSchema.parse({ ok: true, expiresAt: renewed.expiresAtS, execToken }),
      );
    }),
    release: auth.client("sandbox.release", ReleaseRequestSchema, async ({ leaseId }, claims) => {
      // §3.3: "sandbox.release is idempotent and returns the same response even for absent or
      // unowned leases, without acting on others' leases." The outcome is advisory only.
      await lifecycle.transitions(store.release(leaseId, claims.client).transitions);
      return reply({ released: true });
    }),
    list: auth.client("sandbox.list", ListRequestSchema, async ({ client }, claims) => {
      if (client !== undefined && client !== claims.client) return forbidden();
      const { leases, transitions } = store.list(claims.client);
      await lifecycle.transitions(transitions);
      return reply(
        ListResponseSchema.parse(leases.flatMap((lease) => renderLease(node, lease) ?? [])),
      );
    }),
  };
}
