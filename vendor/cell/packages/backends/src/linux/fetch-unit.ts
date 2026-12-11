import type { RegistryConfig } from "@cell/executor";
import type { Dirent, Stats } from "node:fs";

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { DependencyCommands } from "./dependency-helper-process.js";
import type { DependencyFetchOutcome, DependencyFetchRequest } from "./dependency-preparer.js";
import type { CommandRequest, CommandResult } from "./process.js";

import { confinedIO } from "./dependency-cache.js";
import { record } from "./dependency-inputs.js";
import { FETCH_UNIT_PREFIX, podmanFetchArgv, safeFetchBind } from "./fetch-argv.js";
import { FETCH_DRIVER_START_FAILED, fetchBunfig, fetchDriverSource } from "./fetch-driver.js";
import { type RegistryProxy, startRegistryProxy } from "./registry-proxy.js";
import { isSafeId, safeToRemove, text } from "./validation.js";

export interface FetchLease {
  /** Registers the fetch unit for release-time removal. */
  beginFetch(leaseId: string): string;
  fetchOpen(leaseId: string): boolean;
  removeFetchUnit(leaseId: string): Promise<void>;
  createFetchUnit(leaseId: string, create: () => Promise<CommandResult>): Promise<CommandResult>;
  endFetch(leaseId: string): Promise<void>;
}

interface FetchOptions {
  readonly commands: DependencyCommands;
  readonly registry: RegistryConfig;
  readonly origins: readonly string[];
  readonly cgroupParent: string | undefined;
  readonly controlRoot: string;
  readonly serviceUid: number;
  readonly timeoutMs: number;
  readonly sweepStaging: () => Promise<void>;
}

const unavailable = {
  ok: false,
  reason: "unavailable",
  detail: "Dependency fetch unit unavailable",
} as const;
const closed = {
  ok: false,
  reason: "aborted",
  detail: "Dependency fetch stopped because the lease closed",
} as const;
const aborted = { ok: false, reason: "aborted", detail: "Dependency fill was aborted" } as const;

export function fetchSettings(options: {
  readonly serviceUid: number;
  readonly dependencyFetchControlRoot?: string;
  readonly dependencyFetchTimeoutMs?: number;
}): Pick<FetchOptions, "controlRoot" | "timeoutMs"> {
  const controlRoot =
    options.dependencyFetchControlRoot ?? "/run/user/" + String(options.serviceUid) + "/cell-fetch";
  const timeoutMs = options.dependencyFetchTimeoutMs ?? 600_000;
  if (!safeFetchBind(controlRoot) || Buffer.byteLength(controlRoot) > 64)
    throw new Error("dependency fetch control root is invalid");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error("dependency fetch deadline must be a positive integer");
  return { controlRoot, timeoutMs };
}

export async function removeDependencyFetchContainer(
  commands: DependencyCommands,
  name: string,
): Promise<boolean> {
  try {
    const result = await commands.run(
      commands.base(["rm", "--force", "--volumes", "--time", "0", name], {
        timeoutMs: 10_000,
        outputMaxBytes: 4096,
      }),
    );
    return (
      !result.timedOut &&
      (result.code === 0 ||
        (!result.outputLimitReached && safeToRemove(result.code, result.stderr)))
    );
  } catch {
    return false;
  }
}

function isRetirement(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("slot must be retired:");
}

function termination(
  request: DependencyFetchRequest,
  lease: FetchLease,
): typeof aborted | typeof closed | undefined {
  if (request.signal.aborted) return aborted;
  if (!lease.fetchOpen(request.leaseId)) return closed;
  return undefined;
}

function failure(detail: string, stderr?: Uint8Array): DependencyFetchOutcome {
  // Drop one terminal line ending and map each byte to ASCII so truncation
  // cannot split a character or introduce another line in the operator detail.
  const tail =
    stderr === undefined
      ? ""
      : Buffer.from(stderr.subarray(-4098))
          .toString("latin1")
          .replace(/\r?\n$/u, "")
          .replaceAll(/[^ -~]/gu, "?")
          .slice(-4096);
  return { ok: false, reason: "build_failed", detail: tail === "" ? detail : detail + "\n" + tail };
}

function commandFailed(result: CommandResult): boolean {
  return result.code !== 0 || result.timedOut || result.outputLimitReached;
}

function classify(
  result: CommandResult,
  proxy: RegistryProxy,
  stderr: Uint8Array,
): DependencyFetchOutcome {
  if (commandFailed(result)) return unavailable;
  const state: unknown = JSON.parse(text(result.stdout));
  if (!record(state)) return unavailable;
  const { Status, ExitCode, OOMKilled, Error: stateError, StartedAt } = state;
  if (
    (Status !== "exited" && Status !== "stopped") ||
    typeof ExitCode !== "number" ||
    !Number.isSafeInteger(ExitCode) ||
    ExitCode < 0 ||
    typeof OOMKilled !== "boolean" ||
    stateError !== "" ||
    typeof StartedAt !== "string" ||
    !Number.isFinite(Date.parse(StartedAt)) ||
    StartedAt.startsWith("0001-01-01") ||
    ExitCode === FETCH_DRIVER_START_FAILED
  )
    return unavailable;
  const { denied, upstreamFailures, internalErrors } = proxy.stats();
  if (ExitCode !== 0 && internalErrors > 0) return unavailable;
  if (OOMKilled) return failure("Dependency fetch ran out of memory", stderr);
  if (ExitCode === 0) return { ok: true };
  return failure(
    `Dependency fetch exited with code ${String(ExitCode)} (proxy denied ${String(denied)}, upstream failures ${String(upstreamFailures)}, internal errors ${String(internalErrors)})`,
    stderr,
  );
}

async function cleanup(
  steps: readonly (() => Promise<void>)[],
  retirement: Error | undefined,
): Promise<void> {
  const errors: unknown[] = retirement === undefined ? [] : [retirement];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
}

export class FetchUnit {
  private readiness?: Promise<void>;
  private readonly options: FetchOptions;
  private readonly bunfig: string;

  constructor(options: FetchOptions) {
    this.options = options;
    this.bunfig = fetchBunfig(options.registry);
  }

  ready(): Promise<void> {
    this.readiness ??= this.sweep().catch((error: unknown) => {
      delete this.readiness;
      throw error;
    });
    return this.readiness;
  }

  async fetch(request: DependencyFetchRequest, lease: FetchLease): Promise<DependencyFetchOutcome> {
    const notOpen = termination(request, lease);
    if (notOpen !== undefined) return notOpen;
    const { leaseId } = request;
    const name = lease.beginFetch(leaseId);
    const { controlRoot, origins } = this.options;
    let control: string | undefined;
    let proxy: RegistryProxy | undefined;
    let retirement: Error | undefined;
    let outcome: DependencyFetchOutcome = unavailable;
    try {
      const path = join(controlRoot, randomBytes(8).toString("hex"));
      const socketPath = join(path, "proxy.sock");
      if (Buffer.byteLength(socketPath) > 100) return unavailable;
      await this.ensureControlRoot();
      await confinedIO(controlRoot, path, mkdir, { mode: 0o755, recursive: false });
      control = path;
      await this.writeControlFiles(control);
      proxy = await startRegistryProxy({ socketPath, origins });
      await confinedIO(controlRoot, socketPath, chmod, 0o666);
      await lease.removeFetchUnit(leaseId);
      outcome = await this.runUnit(request, lease, name, control, proxy);
    } catch (error) {
      if (isRetirement(error)) retirement = error;
      else outcome = termination(request, lease) ?? unavailable;
    } finally {
      await cleanup(
        [
          (): Promise<void> => lease.endFetch(leaseId),
          async (): Promise<void> => {
            await proxy?.stop();
          },
          async (): Promise<void> => {
            if (control !== undefined) await this.removeControl(control);
          },
        ],
        retirement,
      );
    }
    return termination(request, lease) ?? outcome;
  }

  private async runUnit(
    request: DependencyFetchRequest,
    lease: FetchLease,
    name: string,
    control: string,
    proxy: RegistryProxy,
  ): Promise<DependencyFetchOutcome> {
    const { cgroupParent, timeoutMs } = this.options;
    const { signal } = request;
    const beforeCreate = termination(request, lease);
    if (beforeCreate !== undefined) return beforeCreate;
    const created = await lease.createFetchUnit(request.leaseId, () =>
      this.run(podmanFetchArgv({ ...request, control, cgroupParent }), {
        outputMaxBytes: 4096,
        signal,
      }),
    );
    const afterCreate = termination(request, lease);
    if (afterCreate !== undefined) return afterCreate;
    if (created.code !== 0 || created.timedOut) return unavailable;
    const started = await this.run(["start", "--attach", name], {
      timeoutMs,
      outputMaxBytes: 65_536,
      signal,
    });
    const afterStart = termination(request, lease);
    if (afterStart !== undefined) return afterStart;
    if (started.timedOut) return failure("Dependency fetch timed out");
    return classify(
      await this.run(["inspect", "--type", "container", "--format", "{{json .State}}", name], {
        outputMaxBytes: 65_536,
      }),
      proxy,
      started.stderr,
    );
  }

  private run(argv: readonly string[], extras: Partial<CommandRequest>): Promise<CommandResult> {
    const { commands } = this.options;
    return commands.run(commands.base(argv, extras));
  }

  private async ensureControlRoot(): Promise<void> {
    const { controlRoot, serviceUid } = this.options;
    const parent = dirname(controlRoot);
    try {
      await confinedIO(parent, controlRoot, mkdir, { mode: 0o700, recursive: false });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    const info = await confinedIO<Promise<Stats>, [{ bigint: false }]>(parent, controlRoot, lstat, {
      bigint: false,
    });
    if (!info.isDirectory() || info.uid !== serviceUid || (info.mode & 0o077) !== 0)
      throw new Error("Dependency fetch control root is not private");
  }

  private async writeControlFiles(control: string): Promise<void> {
    const { controlRoot } = this.options;
    // Bun's resolver must be able to list the read-only bind as an unmapped user.
    await confinedIO(controlRoot, control, chmod, 0o755);
    for (const [name, source] of [
      ["driver.js", fetchDriverSource()],
      ["bunfig.toml", this.bunfig],
    ] as const) {
      const path = join(control, name);
      await confinedIO(controlRoot, path, writeFile, source, { mode: 0o444, flag: "wx" });
      await confinedIO(controlRoot, path, chmod, 0o444);
    }
  }

  private removeControl(path: string): Promise<void> {
    return confinedIO(this.options.controlRoot, path, rm, { recursive: true, force: true });
  }

  private async sweep(): Promise<void> {
    const listed = await this.run(["ps", "--all", "--format", "{{.Names}}"], {
      outputMaxBytes: 1024 * 1024,
    });
    if (commandFailed(listed)) throw new Error("Dependency fetch sweep unavailable");
    for (const name of text(listed.stdout).split(/\r?\n/u)) {
      if (!name.startsWith(FETCH_UNIT_PREFIX) || !isSafeId(name.slice(FETCH_UNIT_PREFIX.length)))
        continue;
      if (!(await removeDependencyFetchContainer(this.options.commands, name)))
        throw new Error("Orphan dependency fetch removal could not be proven");
    }
    await this.options.sweepStaging();
    await this.sweepControl();
  }

  private async sweepControl(): Promise<void> {
    const { controlRoot } = this.options;
    await this.ensureControlRoot();
    const children = await confinedIO<Promise<Dirent[]>, [{ withFileTypes: true }]>(
      dirname(controlRoot),
      controlRoot,
      readdir,
      { withFileTypes: true },
    );
    for (const child of children) {
      if (child.isDirectory() && /^[0-9a-f]{16}$/u.test(child.name))
        await this.removeControl(join(controlRoot, child.name));
    }
  }
}
