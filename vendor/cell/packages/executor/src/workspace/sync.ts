import {
  type ManifestEntry,
  parseWorkspaceInspection,
  SyncPlanRequestSchema,
  type SyncPlanResponse,
} from "@cell/contract";
import { createHash } from "node:crypto";

import type { InspectedEntry } from "./inspection.js";

import { paxMilliseconds } from "./mtime.js";
import { calculatePlan } from "./plan.js";
import { maxArchiveWireBytes, maxEntryPayloadBytes } from "./transfer-limits.js";

export interface ArchiveEntry {
  path: string;
  type: string;
  size: number;
  mtime: string;
  mode: number;
  data: Uint8Array;
  sparse: boolean;
  /** Raw wire target. WorkspaceSync validates it only by matching the planned link. */
  link?: string;
}

/** Lease expiration is expressed in milliseconds since the Unix epoch. */
export interface LeaseState {
  state: "active" | "released" | "expired" | "preempted";
  expiresAt: number;
}

/**
 * Stages a snapshot without publishing it. The returned commit must atomically
 * recheck the given lease and signal with publication, and return false or throw
 * without publishing if the lease is inactive, expired or the signal is aborted.
 * The lease lifecycle and commit must share the synchronization that makes that
 * check and publication indivisible. Staging must never publish on its own.
 * A durable publisher must also consume the current unready generation passed as
 * the fence, rejecting missing or stale fences under that same synchronization.
 */
export interface WorkspacePublisher {
  (
    manifest: readonly ManifestEntry[],
    lease: string,
    leaseState: () => LeaseState,
    signal: AbortSignal,
    fence?: number,
  ): Promise<{ commit(): boolean }>;
  readonly markUnready?: (lease: string) => number;
}

/** Stage the manifest and return the synchronous admission check for tree publication. */
export type PrepareWorkspacePublication = (signal: AbortSignal) => Promise<{
  admit(): boolean;
  commit(signal: AbortSignal): Promise<void>;
}>;

/**
 * Remove old entries before installing replacements. Extraction must use no-follow,
 * workspace-confined semantics. Both calls must stop mutating when the lease signal aborts.
 */
export interface WorkspaceApplier {
  /** Confined, read-only inspection under exclusive access. With file hints, nonmatching files may be reported as stale instead of hashed. */
  inspect?(
    signal: AbortSignal,
    wanted?: readonly Pick<ManifestEntry, "path" | "size">[],
  ): Promise<readonly InspectedEntry[]>;
  /** Recursive removal of protected descendants in stale directories is not yet supported. */
  removeEntries(paths: readonly string[], signal?: AbortSignal): Promise<void>;
  installEntries(entries: readonly ArchiveEntry[], signal?: AbortSignal): Promise<void>;
  /**
   * Stage entries without changing the workspace, then run the optional prepare hook.
   * Immediately before authorizing publication, call its admission check. False
   * discards the stage without changing the tree or committing the manifest.
   * The operation must stop mutating and settle promptly when signal aborts.
   * Keep exclusive writer access from the first mutation through the manifest commit.
   * For Linux, atomicity means no in-unit process can observe a partially published
   * tree during the pause, not that failures roll back published entries.
   */
  applyBatch?(
    remove: readonly string[],
    entries: readonly ArchiveEntry[],
    signal: AbortSignal,
    prepare: PrepareWorkspacePublication,
  ): Promise<void>;
}

export interface ArchiveReader {
  read(signal?: AbortSignal): Promise<{ bytes: number; entries: readonly ArchiveEntry[] }>;
}

interface Plan {
  lease: string;
  generation: number;
  response: SyncPlanResponse;
  manifest: ManifestEntry[];
}

export class SyncReject extends Error {
  readonly code = "reject";

  constructor() {
    super("Invalid workspace synchronization");
  }
}

export class SyncQuota extends Error {
  readonly code = "quota";
}

export class SyncUnavailable extends Error {
  readonly code = "unavailable";
}

export class SyncPreempted extends Error {
  readonly code = "preempted";
}

export class SyncLeaseInvalid extends Error {
  readonly code = "lease_invalid";
}

function reject(): never {
  throw new SyncReject();
}

function validateEntry(entry: ArchiveEntry, planned: ManifestEntry): void {
  const sparse: unknown = entry.sparse;
  if (
    (entry.type !== "file" && entry.type !== "directory" && entry.type !== "symlink") ||
    entry.type !== planned.type ||
    sparse !== false ||
    typeof entry.mtime !== "string" ||
    !Number.isInteger(entry.mode) ||
    entry.mode < 0 ||
    (planned.type !== "symlink" && entry.mode > 0o777) ||
    entry.size !== planned.size ||
    (planned.type !== "symlink" && entry.mode !== planned.mode) ||
    !(entry.data instanceof Uint8Array) ||
    entry.data.length !== entry.size ||
    (planned.type === "symlink" && entry.link !== planned.link)
  ) {
    reject();
  }
  try {
    if (paxMilliseconds(entry.mtime) !== BigInt(planned.mtime)) reject();
  } catch {
    reject();
  }
  if (planned.type === "file") {
    const bytes = Buffer.from(entry.data);
    const content = bytes.toString("latin1");
    if (
      createHash("sha256").update(bytes).digest("hex") !== planned.sha256 ||
      /(?<![A-Za-z0-9_-])(?:ll_agt_|ghp_|gho_)[A-Za-z0-9_]{20,}/u.test(content) ||
      /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/u.test(content)
    )
      reject();
  }
}

function validateArchive(plan: Plan, entries: readonly ArchiveEntry[], bytes: number): void {
  const { need } = plan.response;
  const manifest = new Map(plan.manifest.map((entry) => [entry.path, entry]));
  if (!Array.isArray(entries) || entries.length !== need.length) reject();
  for (const [index, value] of (entries as unknown[]).entries()) {
    if (
      typeof value !== "object" ||
      value === null ||
      !("path" in value) ||
      value.path !== need[index]
    )
      reject();
    const entry = value as ArchiveEntry;
    const expected = manifest.get(entry.path);
    if (expected === undefined) reject();
    validateEntry(entry, expected);
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0) reject();
}

const arrayIsArray = Array.isArray;
const ownKeys = Reflect.ownKeys;
const getPrototypeOf = Object.getPrototypeOf;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const defineProperty = Object.defineProperty;
const apply = Reflect.apply;
const ByteArray = Uint8Array;
const byteLengthDescriptor = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(ByteArray.prototype),
  "length",
);
const byteLength =
  byteLengthDescriptor === undefined
    ? undefined
    : (Reflect.get(byteLengthDescriptor, "get") as (this: Uint8Array) => number);

function dataDescriptor(value: object, key: string | symbol): PropertyDescriptor {
  const descriptor = getOwnPropertyDescriptor(value, key);
  if (typeof key !== "string" || descriptor === undefined || !("value" in descriptor)) reject();
  return descriptor;
}

function copyBytes(value: object): Uint8Array {
  if (byteLength === undefined) return reject();
  const length = apply(byteLength, value, []) as number;
  // Integer-indexed elements cannot be accessors; ignore all expando properties.
  const result = new ByteArray(length);
  for (let index = 0; index < length; index += 1) result[index] = (value as Uint8Array)[index] ?? 0;
  return result;
}

function copyObject(value: object, array: boolean): unknown {
  const result: unknown[] | Record<string, unknown> = array ? [] : {};
  for (const key of ownKeys(value)) {
    const descriptor = dataDescriptor(value, key);
    if (array && key === "length") continue;
    defineProperty(result, key, {
      value: copyInput(descriptor.value as unknown),
      enumerable: descriptor.enumerable === true,
      writable: true,
      configurable: true,
    });
  }
  if (array) (result as unknown[]).length = (value as unknown[]).length;
  return result;
}

function copyInput(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : reject();
  if (typeof value !== "object") return reject();
  const prototype: unknown = getPrototypeOf(value);
  if (prototype === ByteArray.prototype) return copyBytes(value);
  const array = arrayIsArray(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    return reject();
  return copyObject(value, array);
}

function canonicalInput(value: unknown): unknown {
  try {
    return copyInput(value);
  } catch {
    return reject();
  }
}

function manifestInput(value: unknown): unknown {
  const copy = canonicalInput(value);
  if (arrayIsArray(copy)) {
    for (const item of copy as unknown[]) {
      if (
        typeof item === "object" &&
        item !== null &&
        "type" in item &&
        item.type === "symlink" &&
        hasOwn(item, "mode")
      ) {
        const mode: unknown = Reflect.get(item, "mode");
        if (!Number.isInteger(mode) || typeof mode !== "number" || mode < 0 || mode > 0o777)
          reject();
        defineProperty(item, "mode", { value: 0 });
      }
    }
  }
  return copy;
}

export function validateDesiredManifest(value: unknown): ManifestEntry[] {
  const parsed = SyncPlanRequestSchema.shape.args.safeParse({ manifest: manifestInput(value) });
  if (!parsed.success) return reject();
  return parsed.data.manifest;
}

function canonicalArchive(value: unknown): { bytes: number; entries: ArchiveEntry[] } {
  const copy = canonicalInput(value);
  if (
    typeof copy !== "object" ||
    copy === null ||
    !("bytes" in copy) ||
    !("entries" in copy) ||
    !arrayIsArray(copy.entries)
  )
    reject();
  return { bytes: copy.bytes as number, entries: copy.entries as ArchiveEntry[] };
}

/**
 * Synchronizes plain data decoded by the node wire decoder. Wire bytes are untrusted;
 * in-process objects and intrinsics are trusted. Record accessors and exotic prototypes
 * are rejected. Byte arrays contribute only their indexed data.
 * The clock returns milliseconds since the Unix epoch. The lease signal must abort on
 * release, expiry or preemption and remains aborted thereafter. nextId must never
 * return an identifier it has returned before. remainingStorage returns bytes.
 * initial describes the actual workspace snapshot; ready indicates whether it is
 * usable. After invalidation, inspected must describe the actual workspace
 * snapshot before a new plan can be issued. A durable publisher couples staging with
 * its markUnready hook unless an explicit beforeMutation hook is supplied. The hook
 * must durably invalidate readiness, return its fence, or throw. The in-memory
 * readiness flag is a cache, not authority for live admission.
 */
export class WorkspaceSync {
  private current: Plan | undefined;
  private readonly ids = new Map<string, number>();
  private snapshot: ManifestEntry[] | undefined;
  private stale: readonly string[] = [];
  private generation = 0;
  private ready: boolean;
  private busy = false;
  private needsInspection = false;
  private readonly now: () => number;
  private readonly nextId: () => string;
  private readonly applier: WorkspaceApplier;
  private readonly publish: WorkspacePublisher;
  private readonly remainingStorage: () => number;
  private readonly beforeMutation: ((lease: string) => void) | undefined;
  private mutationFence: number | undefined;

  constructor(
    now: () => number,
    nextId: () => string,
    applier: WorkspaceApplier,
    publish: WorkspacePublisher,
    initial: readonly ManifestEntry[] = [],
    ready = false,
    remainingStorage: () => number = () => Number.MAX_SAFE_INTEGER,
    beforeMutation?: (lease: string) => number,
  ) {
    this.remainingStorage = remainingStorage;
    this.now = now;
    this.nextId = nextId;
    this.applier = applier;
    this.publish = publish;
    this.snapshot = structuredClone([...initial]);
    this.ready = ready;
    const markUnready = beforeMutation ?? publish.markUnready;
    if (markUnready !== undefined) {
      this.beforeMutation = (lease): void => {
        this.mutationFence = markUnready(lease);
      };
    }
  }

  /** Restore a recovered snapshot, or require inspection for the empty unready recovery fallback. */
  static restore(
    snapshot: { readonly manifest: readonly ManifestEntry[]; readonly ready: boolean },
    options: {
      now: () => number;
      nextId: () => string;
      applier: WorkspaceApplier;
      publish: WorkspacePublisher;
      remainingStorage?: () => number;
      beforeMutation?: (lease: string) => number;
    },
  ): WorkspaceSync {
    const sync = new WorkspaceSync(
      options.now,
      options.nextId,
      options.applier,
      options.publish,
      snapshot.manifest,
      snapshot.ready,
      options.remainingStorage,
      options.beforeMutation,
    );
    // Recovery's fallback does not attest that the retained tree is empty.
    if (!snapshot.ready && snapshot.manifest.length === 0) sync.snapshot = undefined;
    return sync;
  }

  isReady(): boolean {
    return this.ready;
  }

  requiresInspection(): boolean {
    return this.needsInspection || this.snapshot === undefined;
  }

  plan(
    lease: string,
    leaseState: () => LeaseState,
    desired: ManifestEntry[],
    inspected?: ManifestEntry[],
    stale: readonly string[] = [],
  ): SyncPlanResponse {
    this.checkLease(leaseState);
    try {
      const manifest = validateDesiredManifest(desired);
      const inspectedInput = inspected === undefined ? undefined : manifestInput(inspected);
      this.checkLease(leaseState);
      if (this.busy) throw new SyncUnavailable();
      if (this.needsInspection || inspected !== undefined || this.snapshot === undefined) {
        const actual = parseWorkspaceInspection(inspectedInput);
        if (actual === undefined) reject();
        this.snapshot = actual;
        this.stale = [...stale];
        this.needsInspection = false;
      }
      const id = this.nextId();
      for (const [issued, expiry] of this.ids) {
        if (this.now() >= expiry) this.ids.delete(issued);
      }
      if (this.ids.has(id)) reject();
      let response: SyncPlanResponse;
      try {
        response = calculatePlan(this.snapshot, manifest, id, this.stale);
      } catch {
        return reject();
      }
      const expiry = this.checkLease(leaseState);
      this.ids.set(id, expiry);
      this.current = {
        lease,
        generation: this.generation,
        response,
        manifest,
      };
      return structuredClone(response);
    } catch (error) {
      this.checkLease(leaseState);
      throw error;
    }
  }

  invalidate(lease: string): void {
    if (this.busy) throw new SyncUnavailable();
    this.ready = false;
    this.generation += 1;
    this.needsInspection = true;
    this.beforeMutation?.(lease);
  }

  private checkLease(query: () => LeaseState, signal?: AbortSignal): number {
    const state: unknown = query();
    const now = this.now();
    if (
      typeof state !== "object" ||
      state === null ||
      !("state" in state) ||
      !("expiresAt" in state) ||
      typeof state.expiresAt !== "number" ||
      !Number.isSafeInteger(state.expiresAt) ||
      state.expiresAt < 0 ||
      !Number.isFinite(now) ||
      (state.state !== "active" &&
        state.state !== "released" &&
        state.state !== "expired" &&
        state.state !== "preempted")
    )
      reject();
    if (state.state === "preempted") throw new SyncPreempted();
    if (state.state !== "active" || now >= state.expiresAt || signal?.aborted === true)
      throw new SyncLeaseInvalid();
    return state.expiresAt;
  }

  private async untilTermination<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort = (): void => undefined;
    const stopped = new Promise<never>((_resolve, rejectOperation) => {
      abort = (): void => {
        rejectOperation(new SyncLeaseInvalid());
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    try {
      return await Promise.race([operation, stopped]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private validateRequest(planId: string, bytes: number): void {
    if (
      typeof planId !== "string" ||
      planId.length === 0 ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0
    )
      reject();
    if (bytes > maxArchiveWireBytes) throw new SyncQuota();
  }

  private async readArchive(
    reader: ArchiveReader,
    signal: AbortSignal,
    leaseState: () => LeaseState,
    bytes: number,
  ): Promise<ArchiveEntry[]> {
    const archive: unknown = await this.untilTermination(reader.read(signal), signal);
    this.checkLease(leaseState, signal);
    const canonical = canonicalArchive(archive);
    if (!Number.isSafeInteger(canonical.bytes) || canonical.bytes < 0) reject();
    if (canonical.bytes > maxArchiveWireBytes) throw new SyncQuota();
    if (canonical.bytes !== bytes) reject();
    let total = 0;
    for (const entry of canonical.entries as unknown[]) {
      if (
        typeof entry !== "object" ||
        entry === null ||
        !("size" in entry) ||
        typeof entry.size !== "number" ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0
      )
        reject();
      total += entry.size;
      if (total > maxEntryPayloadBytes) throw new SyncQuota();
    }
    const remaining = this.remainingStorage();
    if (!Number.isSafeInteger(remaining) || remaining < 0) reject();
    if (total > remaining) throw new SyncQuota();
    return canonical.entries;
  }

  private async stageManifest(
    plan: Plan,
    leaseState: () => LeaseState,
    signal: AbortSignal,
    fence: number | undefined,
  ): Promise<{ commit(): boolean }> {
    this.checkLease(leaseState, signal);
    const commit = await this.untilTermination(
      this.publish(structuredClone(plan.manifest), plan.lease, leaseState, signal, fence),
      signal,
    );
    const candidate: unknown = commit;
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      !("commit" in candidate) ||
      typeof candidate.commit !== "function"
    )
      reject();
    return commit;
  }

  private canPublish(leaseState: () => LeaseState, signal: AbortSignal): boolean {
    try {
      this.checkLease(leaseState, signal);
      return true;
    } catch (error) {
      if (error instanceof SyncLeaseInvalid || error instanceof SyncPreempted) return false;
      throw error;
    }
  }

  private prepareMutation(
    plan: Plan,
    entries: readonly ArchiveEntry[],
    bytes: number,
    leaseState: () => LeaseState,
    signal: AbortSignal,
  ): void {
    this.mutationFence = undefined;
    // Once admitted, even an apply that fails validation must remain unready after restart.
    this.beforeMutation?.(plan.lease);
    validateArchive(plan, entries, bytes);
    this.checkLease(leaseState, signal);
    this.ready = false;
    this.generation += 1;
    this.needsInspection = true;
  }

  private async applyAndPublish(
    plan: Plan,
    entries: readonly ArchiveEntry[],
    bytes: number,
    leaseState: () => LeaseState,
    signal: AbortSignal,
  ): Promise<void> {
    this.prepareMutation(plan, entries, bytes, leaseState, signal);
    const fence = this.mutationFence;
    if (this.applier.applyBatch !== undefined) {
      await this.applier.applyBatch(plan.response.remove, entries, signal, async (active) => {
        const manifest = await this.stageManifest(plan, leaseState, active, fence);
        return {
          admit: (): boolean => this.canPublish(leaseState, active),
          commit: (commitSignal): Promise<void> => {
            this.checkLease(leaseState, commitSignal);
            if (!manifest.commit()) reject();
            return Promise.resolve();
          },
        };
      });
      return;
    }
    await this.untilTermination(this.applier.removeEntries(plan.response.remove, signal), signal);
    this.checkLease(leaseState, signal);
    await this.untilTermination(this.applier.installEntries(entries, signal), signal);
    const manifest = await this.stageManifest(plan, leaseState, signal, fence);
    this.checkLease(leaseState, signal);
    if (!manifest.commit()) reject();
  }

  async apply(
    lease: string,
    leaseState: () => LeaseState,
    signal: AbortSignal,
    planId: string,
    bytes: number,
    reader: ArchiveReader,
  ): Promise<{ applied: number; bytes: number }> {
    this.checkLease(leaseState, signal);
    this.validateRequest(planId, bytes);
    let entries: ArchiveEntry[];
    try {
      entries = await this.readArchive(reader, signal, leaseState, bytes);
    } catch (error) {
      try {
        this.checkLease(leaseState, signal);
      } catch (leaseError) {
        this.ready = false;
        this.needsInspection = true;
        throw leaseError;
      }
      throw error;
    }
    this.checkLease(leaseState, signal);
    const plan = this.current;
    if (plan?.response.planId === planId && plan.lease === lease && this.busy)
      throw new SyncUnavailable();
    if (
      plan?.response.planId !== planId ||
      plan.lease !== lease ||
      plan.generation !== this.generation
    )
      reject();
    this.checkLease(leaseState, signal);
    this.busy = true;
    this.ready = false;
    try {
      await this.applyAndPublish(plan, entries, bytes, leaseState, signal);
      this.checkLease(leaseState, signal);
      this.snapshot = structuredClone(plan.manifest);
      this.stale = [];
      this.needsInspection = false;
      this.ready = true;
      return { applied: entries.length, bytes };
    } catch (error) {
      try {
        this.checkLease(leaseState, signal);
      } catch (leaseError) {
        this.ready = false;
        this.needsInspection = true;
        throw leaseError;
      }
      throw error;
    } finally {
      this.ids.delete(plan.response.planId);
      this.current = undefined;
      this.busy = false;
    }
  }
}
