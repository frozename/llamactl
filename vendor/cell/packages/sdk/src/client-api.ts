import type {
  AcquireRequest,
  AcquireResponse,
  DeferReason,
  EpochS,
  ExecRequest,
  HelloRequest,
  ManifestEntry,
  PrepareRequest,
  PrepareResponse,
  ReleaseRequest,
  RenewRequest,
  RenewResponse,
  SignalRequest,
  StreamResult,
  SyncApplyRequest,
  SyncPlanRequest,
  SyncPlanResponse,
} from "@cell/contract";

import type { ArchiveEntryInput } from "./archive-writer.js";

type ClientOutput = { readonly stdout: string; readonly stderr: string };

/** A terminal transport failure with its contract-mapped reason and any decoded child output. */
export class DeferError extends Error {
  override readonly name = "DeferError";
  readonly reason: DeferReason;
  readonly output: Partial<ClientOutput>;

  constructor(reason: DeferReason, output: Partial<ClientOutput> = {}) {
    super(reason);
    this.reason = reason;
    this.output = output;
  }
}

export type ClientGrant = Extract<AcquireResponse, { ok: true }>;

interface ClientControlTransport {
  acquire(request: AcquireRequest): Promise<AcquireResponse>;
  release(request: ReleaseRequest): Promise<void>;
  renew(request: RenewRequest): Promise<RenewResponse>;
}

interface ClientDataTransport {
  hello(request: HelloRequest): Promise<string>;
  syncPlan(request: SyncPlanRequest): Promise<SyncPlanResponse>;
  syncApply(request: SyncApplyRequest, archive: AsyncIterable<Uint8Array>): Promise<void>;
  prepare(request: PrepareRequest): Promise<PrepareResponse>;
  /** Return only after verifying the wire result and stripping framing from child output. */
  exec(request: ExecRequest): Promise<Pick<StreamResult, "rc" | "timedOut"> & ClientOutput>;
  signal(request: SignalRequest): Promise<void>;
}

type ClientSnapshot = {
  readonly manifest: readonly ManifestEntry[];
  readonly entries: readonly ArchiveEntryInput[];
  readonly lockfile?: { readonly digest: string };
  readonly bunVersion?: string;
};

export interface RunClientDependencies {
  readonly control: ClientControlTransport;
  readonly connect: (grant: ClientGrant) => Promise<ClientDataTransport>;
  /** Supply a single validated, content-scanned snapshot and the configured exec environment. */
  readonly readLocal: (worktree: string) => Promise<{
    readonly client: string;
    readonly repoKey: string;
    readonly allowlisted: boolean;
    readonly disabled: boolean;
    readonly allowlistedExecEnv: Readonly<Record<string, string>>;
    readonly snapshot: ClientSnapshot;
  }>;
  readonly deferPolicy?: (argv: readonly [string, ...string[]]) => DeferReason | undefined;
  readonly disabled: boolean;
  readonly nowEpochS: () => EpochS;
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** Generate 128 fresh random bits encoded as lowercase hex. */
  readonly randomExecId: () => string;
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
  readonly onSigterm: (handler: () => void) => () => void | Promise<void>;
}
