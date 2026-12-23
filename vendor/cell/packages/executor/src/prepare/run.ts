import type { DataPlaneError, PrepareRequest, PrepareResponse, SandboxKind } from "@cell/contract";

import type { LeaseRuntimeResult } from "../lease/runtime.js";
import type { TupleLocks } from "./locks.js";

import { needsRetirement } from "../backend.js";
import { execErrors } from "../exec/core.js";
import { computePatchSetDigest, deriveCacheKey } from "./cache-key.js";
import { type DependencyInputLimits, validateDependencyInputs } from "./lockfile.js";
import {
  type CacheTuple,
  type DependencyCacheStore,
  type DependencyPreparePin,
  type DependencyPreparer,
  type DependencyViews,
  type EntryCheck,
  type FillOutcome,
  PrepareInputError,
  type PrepareNetwork,
  type ValidatedInputs,
} from "./types.js";

export interface RunPrepareContext extends Pick<PrepareRequest["args"], "lockfileDigest" | "bun"> {
  readonly preparer: DependencyPreparer | undefined;
  readonly store: DependencyCacheStore;
  readonly locks: TupleLocks;
  readonly leaseId: string;
  readonly client: string;
  readonly namespace: string;
  readonly kind: SandboxKind;
  readonly prepareNetwork: PrepareNetwork;
  readonly limits?: Partial<DependencyInputLimits>;
  readonly nowS: () => number;
  readonly leaseError: () => DataPlaneError | undefined;
  readonly signal: AbortSignal;
  readonly retire: (reason: string) => void;
}

type PrepareResult = LeaseRuntimeResult<Pick<PrepareResponse, "cacheKey" | "hit">>;

type WithPreparer = RunPrepareContext & { readonly preparer: DependencyPreparer };
type PreparedRun = WithPreparer & {
  readonly inputs: ValidatedInputs;
  readonly tuple: CacheTuple;
  readonly views: DependencyViews;
  readonly retention: { pin: DependencyPreparePin | undefined; mayHaveView: boolean };
};
const quarantineS = 600;
const unavailable = { ...execErrors.unavailable, message: "Dependency prepare unavailable" };
const unprovenSlot = "Dependency prepare could not prove slot state";

function failed(error: DataPlaneError): PrepareResult {
  return { ok: false, error };
}

function termination(ctx: RunPrepareContext): DataPlaneError | undefined {
  const error = ctx.leaseError();
  if (error !== undefined || !ctx.signal.aborted) return error;
  const reason: unknown = ctx.signal.reason;
  if (reason === "preempted") return execErrors.preempted;
  if (reason === "lease_invalid") return execErrors.lease_invalid;
  return unavailable;
}

class PrepareStopped extends Error {
  readonly error: DataPlaneError;

  constructor(error: DataPlaneError) {
    super(error.message);
    this.error = error;
  }
}

function requireLive(ctx: RunPrepareContext): void {
  const stopped = termination(ctx);
  if (stopped !== undefined) throw new PrepareStopped(stopped);
}

function quarantined({ store, tuple, nowS }: PreparedRun): boolean {
  const now = nowS();
  const until = store.quarantinedUntil(tuple, now);
  return until !== undefined && now < until;
}

async function checkEntry({ store, preparer, tuple }: PreparedRun): Promise<EntryCheck> {
  const entry = store.entry(tuple);
  if (entry === undefined) return "absent";
  return await preparer.checkEntry(tuple, entry.manifestSha256, "fast");
}

function sameViews(current: DependencyViews | null, next: DependencyViews): boolean {
  if (current?.namespace !== next.namespace || current.cacheKey !== next.cacheKey) return false;
  const installed = new Set(current.members);
  return (
    installed.size === next.members.length && next.members.every((path) => installed.has(path))
  );
}

function exposed(
  { store, leaseId, tuple, views, retention }: PreparedRun,
  hit: boolean,
): PrepareResult {
  if (retention.pin === undefined) store.setView(leaseId, { ...tuple, members: views.members });
  else retention.pin.publishView(views.members);
  return { ok: true, reply: { cacheKey: tuple.cacheKey, hit } };
}

async function hit(ctx: PreparedRun): Promise<PrepareResult> {
  const { preparer, tuple, views, store, nowS } = ctx;
  if (quarantined(ctx)) return failed(unavailable);
  ctx.retention.mayHaveView = true;
  if (!sameViews(preparer.currentViews(), views)) {
    await preparer.expose(views);
  }
  requireLive(ctx);
  store.touch(tuple, nowS());
  return exposed(ctx, true);
}

function permitsFetch({ preparer, kind, prepareNetwork }: PreparedRun): boolean {
  return (
    prepareNetwork === "registry" &&
    (kind === "check" || kind === "build") &&
    preparer.fetchPermitted
  );
}

async function fill(ctx: PreparedRun): Promise<PrepareResult> {
  const { preparer, tuple, views, store, nowS } = ctx;
  const previous = preparer.currentViews();
  ctx.retention.mayHaveView = true;
  await preparer.suspend();
  try {
    requireLive(ctx);
    const result = await attemptFill(ctx);
    if (result.ok) {
      const { manifestSha256, bytes, inodes } = result;
      store.recordEntry(
        tuple,
        { manifestSha256, bytes, inodes },
        nowS(),
        ctx.retention.pin === undefined ? undefined : result.publication,
      );
      requireLive(ctx);
      await preparer.expose(views);
      requireLive(ctx);
      return exposed(ctx, false);
    }
    requireLive(ctx);
    if (result.reason === "build_failed")
      store.quarantine(tuple, nowS() + quarantineS, result.reason);
    await preparer.expose(previous);
    ctx.retention.mayHaveView = false;
    return failed(unavailable);
  } catch (error) {
    // A sandbox-caused input rejection after proven recovery is reported, not retired.
    if (error instanceof PrepareStopped || error instanceof PrepareInputError) throw error;
    ctx.retire(unprovenSlot);
    return failed(unavailable);
  }
}

async function attemptFill({ preparer, tuple, inputs, signal }: PreparedRun): Promise<FillOutcome> {
  try {
    return await preparer.fill(tuple, inputs, signal);
  } catch (error) {
    if (error instanceof PrepareStopped || needsRetirement(error)) throw error;
    return { ok: false, reason: "unavailable", detail: unavailable.message };
  }
}

async function sharedHit(ctx: PreparedRun): Promise<PrepareResult | undefined> {
  const release = await ctx.locks.shared(ctx.tuple, ctx.signal);
  try {
    requireLive(ctx);
    const entry = await checkEntry(ctx);
    requireLive(ctx);
    if (entry === "valid") return await hit(ctx);
    return undefined;
  } finally {
    release();
  }
}

async function exclusivePrepare(ctx: PreparedRun): Promise<PrepareResult> {
  const release = await ctx.locks.exclusive(ctx.tuple, ctx.signal);
  try {
    requireLive(ctx);
    const entry = await checkEntry(ctx);
    requireLive(ctx);
    if (entry === "valid") return await hit(ctx);
    if (entry === "corrupt") {
      await ctx.preparer.discard(ctx.tuple);
      ctx.store.removeEntry(ctx.tuple);
      requireLive(ctx);
    }
    if (quarantined(ctx) || !permitsFetch(ctx)) return failed(unavailable);
    return await fill(ctx);
  } finally {
    release();
  }
}

async function prepare(ctx: WithPreparer): Promise<PrepareResult> {
  const { preparer, signal, client, namespace, bun, kind, lockfileDigest, limits } = ctx;
  const rawInputs = await preparer.readInputs(signal);
  requireLive(ctx);
  const inputs = validateDependencyInputs(
    rawInputs,
    lockfileDigest,
    preparer.registryOrigins,
    limits,
  );
  const cacheKey = deriveCacheKey({
    ...preparer.platform,
    lockfileBytes: inputs.lockfile.bytes,
    bun,
    kind,
    registryIdentity: preparer.registryIdentity,
    patchSetDigest: computePatchSetDigest(inputs.patches),
  });
  const tuple = { client, namespace, cacheKey };
  const views = { namespace, cacheKey, members: inputs.members.map(({ path }) => path) };
  const pin = ctx.store.pin?.(tuple, ctx.leaseId);
  if (pin === false) return failed(unavailable);
  const retention = { pin, mayHaveView: false };
  const run = { ...ctx, inputs, tuple, views, retention };
  try {
    if (quarantined(run)) return failed(unavailable);
    return (await sharedHit(run)) ?? (await exclusivePrepare(run));
  } finally {
    if (!retention.mayHaveView) pin?.release();
  }
}

export async function runPrepare(ctx: RunPrepareContext): Promise<PrepareResult> {
  const { preparer } = ctx;
  if (preparer === undefined) {
    return failed({ ...unavailable, message: "Prepare not implemented for this node/class" });
  }
  try {
    requireLive(ctx);
    const result = await prepare({ ...ctx, preparer });
    const ended = termination(ctx);
    return ended === undefined ? result : failed(ended);
  } catch (error) {
    if (needsRetirement(error)) ctx.retire(unprovenSlot);
    const ended = termination(ctx);
    if (ended !== undefined) return failed(ended);
    if (error instanceof PrepareStopped) return failed(error.error);
    if (error instanceof PrepareInputError)
      return failed({ ...execErrors.reject, message: error.message });
    return failed(unavailable);
  }
}
