import {
  AcquireResponseSchema,
  type DataPlaneVerb,
  decodeExecToken,
  type DeferReason,
  formatDeferMarker,
  formatTimeoutMarker,
  HelloRequestSchema,
  type LeaseOutcome,
  neutralizeChildLine,
  PrepareRequestSchema,
  type PrepareResponse,
  PrepareResponseSchema,
  ReleaseRequestSchema,
  SignalRequestSchema,
  SyncApplyRequestSchema,
  SyncPlanRequestSchema,
  SyncPlanResponseSchema,
} from "@cell/contract";

import { prepareArchive } from "./archive-writer.js";
import { type ClientGrant, DeferError, type RunClientDependencies } from "./client-api.js";
import { type ClientOptions, parseClientOptions } from "./client-options.js";
import { startRenewing } from "./client-renewal.js";
import { ContractMismatchError } from "./version.js";
import { buildCliAcquire, buildCliExec, mapCliClass, parseHello } from "./wire.js";

type LocalClient = Awaited<ReturnType<RunClientDependencies["readLocal"]>>;
type DataClient = Awaited<ReturnType<RunClientDependencies["connect"]>>;

function neutralizeOutput(text: string): string {
  return text.split("\n").map(neutralizeChildLine).join("\n");
}

function markerSuffix(stderr: string, marker: string): string {
  const separator = stderr.length > 0 && !stderr.endsWith("\n") ? "\n" : "";
  return separator + marker + "\n";
}

function writeOutput(
  deps: RunClientDependencies,
  stdout: string,
  stderr: string,
  suffix = "",
): void {
  if (stdout.length > 0) deps.writeStdout(neutralizeOutput(stdout));
  if (stderr.length > 0 || suffix.length > 0) deps.writeStderr(neutralizeOutput(stderr) + suffix);
}

function reportFailure(error: unknown, deps: RunClientDependencies): 75 {
  const typed = error instanceof DeferError ? error : undefined;
  const reason =
    typed?.reason ?? (error instanceof ContractMismatchError ? "ContractMismatch" : "client_error");
  const stderr = typed?.output.stderr ?? "";
  try {
    writeOutput(
      deps,
      typed?.output.stdout ?? "",
      stderr,
      markerSuffix(stderr, formatDeferMarker(reason)),
    );
  } catch {
    try {
      deps.writeStderr(formatDeferMarker("client_error") + "\n");
    } catch {
      // Even a broken output sink cannot turn a client failure into a check failure.
    }
  }
  return 75;
}

function classify(error: unknown, fallback: DeferReason): DeferError | ContractMismatchError {
  if (error instanceof DeferError || error instanceof ContractMismatchError) return error;
  return new DeferError(fallback);
}

function parseReply<T>(decode: () => T): T {
  try {
    return decode();
  } catch (error: unknown) {
    throw classify(error, "transport");
  }
}

async function establish(grant: ClientGrant, deps: RunClientDependencies): Promise<DataClient> {
  try {
    return await deps.connect(grant);
  } catch (error: unknown) {
    throw classify(error, "ssh");
  }
}

async function discover(data: DataClient, token: string): Promise<ReturnType<typeof parseHello>> {
  const request = HelloRequestSchema.parse({ verb: "hello", execToken: token, args: {} });
  try {
    return parseHello(await data.hello(request));
  } catch (error: unknown) {
    throw classify(error, "transport");
  }
}

/** Signal is optional. Forward SIGTERM only when advertised and granted. Release terminates the lease either way. */
function requireVerbs(
  advertised: readonly DataPlaneVerb[],
  granted: readonly DataPlaneVerb[],
  lockfile: boolean,
): boolean {
  const required: DataPlaneVerb[] = ["sync-plan", "sync-apply", "exec"];
  if (lockfile) required.push("prepare");
  if (required.some((verb) => !advertised.includes(verb) || !granted.includes(verb)))
    throw new DeferError("client_error");
  return advertised.includes("signal") && granted.includes("signal");
}

async function syncWorkspace(
  data: DataClient,
  token: () => string,
  snapshot: LocalClient["snapshot"],
): Promise<void> {
  const request = SyncPlanRequestSchema.parse({
    verb: "sync-plan",
    execToken: token(),
    args: { manifest: [...snapshot.manifest] },
  });
  const reply = await data.syncPlan(request);
  const plan = parseReply(() => SyncPlanResponseSchema.parse(reply));
  const entries = new Map(snapshot.entries.map((entry) => [entry.path, entry]));
  const archive = prepareArchive(
    plan.need.map((path) => {
      const entry = entries.get(path);
      if (entry === undefined) throw new DeferError("transport");
      return entry;
    }),
  );
  await data.syncApply(
    SyncApplyRequestSchema.parse({
      verb: "sync-apply",
      execToken: token(),
      args: { planId: plan.planId, bytes: archive.bytes },
    }),
    archive.stream(),
  );
}

async function prepareDependencies(
  data: DataClient,
  token: string,
  snapshot: LocalClient["snapshot"],
): Promise<PrepareResponse | undefined> {
  if (snapshot.lockfile === undefined) return;
  const reply = await data.prepare(
    PrepareRequestSchema.parse({
      verb: "prepare",
      execToken: token,
      args: {
        lockfileDigest: snapshot.lockfile.digest,
        bun: snapshot.bunVersion,
        gitContext: null,
      },
    }),
  );
  return parseReply(() => PrepareResponseSchema.parse(reply));
}

function signalForwarder(
  data: DataClient,
  token: () => string,
  enabled: boolean,
): { forward(execId: string): void; settle(): Promise<void> } {
  const pending = new Set<Promise<void>>();
  let active = true;
  const send = async (execId: string): Promise<void> => {
    await data.signal(
      SignalRequestSchema.parse({
        verb: "signal",
        execToken: token(),
        args: { execId, sig: "SIGTERM" },
      }),
    );
  };
  return {
    forward(execId: string): void {
      if (!enabled || !active) return;
      const task = send(execId).catch(() => undefined);
      pending.add(task);
      void task.then(() => pending.delete(task));
    },
    async settle(): Promise<void> {
      active = false;
      await Promise.all(pending);
    },
  };
}

async function execCommand(
  data: DataClient,
  token: () => string,
  options: ClientOptions,
  local: LocalClient,
  grant: ClientGrant,
  deps: RunClientDependencies,
  canSignal: boolean,
): Promise<Awaited<ReturnType<DataClient["exec"]>> & { timeoutS: number }> {
  const execId = deps.randomExecId();
  const exec = buildCliExec(
    options.checkClass,
    {
      verb: "exec",
      execToken: token(),
      args: {
        argv: options.argv,
        cwd: options.cwd,
        env: { ...local.allowlistedExecEnv },
        stdin: null,
        execId,
        timeoutS: grant.limits.timeoutS,
        outputMaxBytes: grant.limits.outputMaxBytes,
      },
    },
    grant.limits.timeoutS,
    options.timeoutS,
  );

  const signals = signalForwarder(data, token, canSignal);
  try {
    const unregister = deps.onSigterm(() => {
      signals.forward(execId);
    });
    try {
      const result = await data.exec(exec);
      if (
        !Number.isInteger(result.rc) ||
        result.rc < 0 ||
        result.rc > 255 ||
        (result.timedOut && result.rc !== 124)
      ) {
        throw new DeferError("transport", { stdout: result.stdout, stderr: result.stderr });
      }
      return { ...result, timeoutS: exec.args.timeoutS };
    } finally {
      try {
        await unregister();
      } catch {
        // Local cleanup must not replace a final result.
      }
    }
  } finally {
    await signals.settle();
  }
}

async function runWithLease(
  grant: ClientGrant,
  options: ClientOptions,
  local: LocalClient,
  deps: RunClientDependencies,
): Promise<number> {
  let renewal: ReturnType<typeof startRenewing> | undefined;
  let outcome: LeaseOutcome | undefined;
  try {
    const claims = decodeExecToken(grant.execToken);
    if (claims?.client !== local.client) throw new DeferError("transport");
    const active = startRenewing(grant, claims, mapCliClass(options.checkClass).ttlS, deps);
    renewal = active;
    const data = await establish(grant, deps);
    const hello = await discover(data, active.token());
    const canSignal = requireVerbs(
      hello.verbs,
      claims.verbs,
      local.snapshot.lockfile !== undefined,
    );
    await syncWorkspace(data, active.token, local.snapshot);
    const prepared = await prepareDependencies(data, active.token(), local.snapshot);
    const result = await execCommand(data, active.token, options, local, grant, deps, canSignal);
    outcome = { rc: result.rc, stage: "exec" };

    if (prepared !== undefined) {
      try {
        deps.writeStderr(
          markerSuffix("", `llamactl sandbox: CACHE_HIT ${prepared.hit ? "1" : "0"}`),
        );
      } catch {
        // Informational evidence cannot replace the exec result.
      }
    }
    const suffix = result.timedOut
      ? markerSuffix(result.stderr, formatTimeoutMarker(options.argv, result.timeoutS))
      : "";
    writeOutput(deps, result.stdout, result.stderr, suffix);
    return result.rc;
  } finally {
    renewal?.stop();
    try {
      await deps.control.release(ReleaseRequestSchema.parse({ leaseId: grant.leaseId, outcome }));
    } catch {
      // A failed release leaves the final CLI outcome unchanged.
    }
  }
}

async function run(options: ClientOptions, deps: RunClientDependencies): Promise<number> {
  const policyReason = deps.deferPolicy?.(options.argv);
  if (policyReason !== undefined) throw new DeferError(policyReason);
  if (deps.disabled) throw new DeferError("disabled");
  const local = await deps.readLocal(options.worktree);
  if (local.disabled) throw new DeferError("disabled");
  if (!local.allowlisted) throw new DeferError("repo_not_allowed");
  const { bunVersion, lockfile } = local.snapshot;
  if (lockfile !== undefined && bunVersion === undefined) throw new DeferError("client_error");
  const request = buildCliAcquire(options.checkClass, {
    client: local.client,
    tag: options.tag,
    requirements: {
      repoKey: local.repoKey,
      ...(bunVersion === undefined ? {} : { bun: bunVersion }),
    },
  });
  const reply = await deps.control.acquire(request);
  const acquired = parseReply(() => AcquireResponseSchema.parse(reply));
  if (!acquired.ok) throw new DeferError(acquired.reason);
  return await runWithLease(acquired, options, local, deps);
}

/** Execute one embedder-selected candidate; the embedder's candidate loop must not write cache markers. */
export async function runClient(
  argv: readonly string[],
  deps: RunClientDependencies,
): Promise<number> {
  try {
    const options = parseClientOptions(argv);
    if (options === undefined) return 64;
    return await run(options, deps);
  } catch (error: unknown) {
    return reportFailure(error, deps);
  }
}
