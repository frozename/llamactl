import type { CacheKey } from "@cell/contract";

export type PrepareNetwork = "none" | "registry";

export interface CacheTuple {
  readonly client: string;
  readonly namespace: string;
  readonly cacheKey: CacheKey;
}

export interface DependencyInputs {
  readonly lockfile: { readonly name: "bun.lock" | "bun.lockb"; readonly bytes: Uint8Array } | null;
  readonly rootManifest: Uint8Array | null;
  readonly members: readonly { readonly path: string; readonly manifest: Uint8Array }[];
  /** UTF-8 patch files use LF only; CR and CRLF are rejected in v1. */
  readonly patches: readonly { readonly path: string; readonly bytes: Uint8Array }[];
}

export interface ValidatedInputs {
  readonly lockfile: { readonly name: "bun.lock"; readonly bytes: Uint8Array };
  readonly rootManifest: Uint8Array;
  readonly members: DependencyInputs["members"];
  readonly patches: readonly {
    readonly key: string;
    readonly path: string;
    readonly bytes: Uint8Array;
  }[];
}

export interface DependencyViews {
  readonly namespace: string;
  readonly cacheKey: CacheKey;
  readonly members: readonly string[];
}

export type EntryCheck = "valid" | "absent" | "corrupt";

/** A storage owner's proof of an exact, independently removable publication. */
export interface DependencyCachePublication {
  readonly owner: string;
  readonly generation: string;
}

export type FillOutcome =
  | {
      ok: true;
      manifestSha256: string;
      bytes: number;
      inodes: number;
      publication?: DependencyCachePublication;
    }
  | { ok: false; reason: "build_failed" | "aborted" | "unavailable"; detail: string };

export interface DependencyPreparer {
  readonly platform: { readonly imageDigest: string; readonly os: "linux"; readonly arch: string };
  readonly registryIdentity: string;
  readonly registryOrigins: readonly string[];
  readonly fetchPermitted: boolean;
  readInputs(signal: AbortSignal): Promise<DependencyInputs>;
  checkEntry(t: CacheTuple, manifestSha256: string, depth: "fast" | "full"): Promise<EntryCheck>;
  discard(t: CacheTuple): Promise<void>;
  suspend(): Promise<void>;
  fill(t: CacheTuple, inputs: ValidatedInputs, signal: AbortSignal): Promise<FillOutcome>;
  expose(views: DependencyViews | null): Promise<void>;
  /** Reports only mounted views. Returns null after suspend until expose succeeds. */
  currentViews(): DependencyViews | null;
}

export interface DependencyCacheStore {
  /** False means the tuple is fenced. Undefined means retention is disabled. */
  pin?(t: CacheTuple, leaseId: string): DependencyPreparePin | false | undefined;
  quarantinedUntil(t: CacheTuple, nowS: number): number | undefined;
  quarantine(t: CacheTuple, untilS: number, reason: string): void;
  entry(t: CacheTuple): { manifestSha256: string } | undefined;
  recordEntry(
    t: CacheTuple,
    s: { manifestSha256: string; bytes: number; inodes: number },
    nowS: number,
    publication?: DependencyCachePublication,
  ): void;
  touch(t: CacheTuple, nowS: number): void;
  removeEntry(t: CacheTuple): void;
  setView(leaseId: string, v: (CacheTuple & { members: readonly string[] }) | null): void;
}

export interface DependencyPreparePin {
  /** Keep the current pin as the mounted reference and retire earlier references for this unit. */
  publishView(members: readonly string[]): void;
  /** Valid only when this attempt proved it left no new view. */
  release(): void;
}

export class PrepareInputError extends Error {}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
