import type { PrepareWorkspacePublication, WorkspaceApplier } from "@cell/executor";

import { SyncLeaseInvalid, SyncUnavailable } from "@cell/executor";
import { dirname } from "node:path";

import type { HelperLauncher } from "./helper-launcher.js";
import type { CommandRequest, CommandResult } from "./process.js";

import { podmanFailure } from "./process.js";
import { safeLeaseName } from "./validation.js";
import {
  checkWorkspaceLease,
  helperArguments,
  runWorkspaceHelper,
  settledWithin,
  untilWorkspaceAbort,
  WorkspaceHelperUnproven,
  workspaceMarkerAction,
} from "./workspace-helper-process.js";
import { encodeWantedFiles } from "./workspace-inspect-input.js";
import { runWorkspaceInspection } from "./workspace-inspect-process.js";
import {
  type RemainingStorage,
  type WorkspaceUpload,
  workspaceUpload,
} from "./workspace-protocol.js";

const unlimited = Number.MAX_SAFE_INTEGER;
// Both Podman pause transitions have 2 s management bounds, plus helper shutdown.
const cancellationBoundMs = 6_000;
const pauseTimeoutMs = 2_000;

interface ActiveBatch {
  readonly controller: AbortController;
  readonly done: Promise<unknown>;
}

export class WorkspaceBatchGate {
  private readonly batches = new Map<string, ActiveBatch>();
  private readonly handles = new Map<string, symbol>();

  registerLease(leaseId: string): () => void {
    const handle = Symbol();
    this.handles.set(leaseId, handle);
    return (): void => {
      if (this.handles.get(leaseId) !== handle) throw new SyncLeaseInvalid();
    };
  }

  forget(leaseId: string): void {
    this.handles.delete(leaseId);
  }

  assertIdle(leaseId: string): void {
    if (this.batches.has(leaseId))
      throw new SyncUnavailable("workspace synchronization is in progress");
  }

  async cancel(leaseId: string): Promise<boolean> {
    const batch = this.batches.get(leaseId);
    if (batch === undefined) return true;
    batch.controller.abort();
    return await settledWithin(batch.done, cancellationBoundMs);
  }

  async apply<T>(
    leaseId: string,
    signal: AbortSignal | undefined,
    run: (active: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.assertIdle(leaseId);
    const controller = new AbortController();
    const active =
      signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
    const done = Promise.resolve().then(async () => {
      checkWorkspaceLease(active);
      return await run(active);
    });
    this.batches.set(leaseId, { controller, done });
    try {
      return await done;
    } finally {
      this.batches.delete(leaseId);
    }
  }
}

type IsolatedBatch = (
  batch: WorkspaceUpload,
  signal: AbortSignal | undefined,
  prepare?: PrepareWorkspacePublication,
) => Promise<void>;

interface WorkspaceLeaseControls {
  readonly launcher: HelperLauncher;
  readonly leaseId: string;
  readonly workspace: string;
  readonly gate: WorkspaceBatchGate;
  readonly assertAvailable: () => void;
  readonly retire: () => void;
  readonly command: (argv: readonly string[]) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
  readonly timeoutMs: number;
  readonly inspectionTimeoutMs: number;
}

async function changePause(
  { leaseId, command, run, retire }: WorkspaceLeaseControls,
  action: "pause" | "unpause",
): Promise<void> {
  try {
    const result = await run({
      ...command([action, safeLeaseName(leaseId)]),
      timeoutMs: pauseTimeoutMs,
      outputMaxBytes: 4096,
    });
    if (result.code === 0 && !result.timedOut) return;
    throw podmanFailure(`Podman ${action}`, result);
  } catch (error) {
    if (action === "unpause") retire();
    throw new SyncUnavailable(`could not ${action} workspace lease`, { cause: error });
  }
}

export function isolatedBatch(controls: WorkspaceLeaseControls): IsolatedBatch {
  const { leaseId, gate } = controls;
  return async (batch, signal, prepare): Promise<void> => {
    controls.assertAvailable();
    const changes = batch.remove.length !== 0 || batch.install.length !== 0;
    if (!changes && prepare === undefined) return;
    await gate.apply(leaseId, signal, async (active) => {
      await pausedBatch(controls, batch, changes, active, prepare);
    });
  };
}

function isolatedInspect(
  controls: WorkspaceLeaseControls,
): NonNullable<WorkspaceApplier["inspect"]> {
  const { leaseId, workspace, gate, command, run, inspectionTimeoutMs } = controls;
  return async (signal, wanted) => {
    controls.assertAvailable();
    // D9 reserves the pause for apply. Check/build units are reaped after every
    // exec, and the runtime fences plans against changes to the workspace generation.
    return await gate.apply(leaseId, signal, async (active) => {
      const request = command(helperArguments(controls.launcher, "inspect", workspace, leaseId));
      const input =
        wanted === undefined ? request : { ...request, stdin: encodeWantedFiles(wanted) };
      return await runWorkspaceInspection(input, run, inspectionTimeoutMs, active);
    });
  };
}

export function linuxWorkspaceApplier(
  controls: WorkspaceLeaseControls,
  remaining: RemainingStorage | undefined,
): WorkspaceApplier {
  return {
    ...workspaceApplier(isolatedBatch(controls), remaining),
    inspect: isolatedInspect(controls),
  };
}

async function pausedBatch(
  controls: WorkspaceLeaseControls,
  batch: WorkspaceUpload,
  changes: boolean,
  signal: AbortSignal,
  prepare: PrepareWorkspacePublication | undefined,
): Promise<void> {
  const { leaseId, workspace, command, timeoutMs } = controls;
  let unfinished = false;
  let helperFinished = false;
  const guarded: PrepareWorkspacePublication | undefined =
    prepare === undefined
      ? undefined
      : async (active): ReturnType<PrepareWorkspacePublication> => {
          const transaction = await prepare(active);
          return {
            ...transaction,
            admit: (): boolean => {
              unfinished = transaction.admit();
              return unfinished;
            },
          };
        };
  await whilePaused(
    (action) => changePause(controls, action),
    async () => {
      let transaction: Awaited<ReturnType<PrepareWorkspacePublication>> | undefined;
      if (changes) {
        const action = guarded === undefined ? "apply" : "publish";
        const request = command(helperArguments(controls.launcher, action, workspace, leaseId));
        transaction = await applyWithSweep(controls, request, batch, signal, guarded);
        helperFinished = true;
      } else if (guarded !== undefined) {
        transaction = await guarded(signal);
        if (!transaction.admit()) throw new SyncLeaseInvalid();
      }
      checkWorkspaceLease(signal);
      if (transaction !== undefined) await untilWorkspaceAbort(signal, transaction.commit(signal));
      unfinished = false;
      if (changes && guarded !== undefined) {
        await workspaceMarkerAction(
          controls.launcher,
          "clear",
          dirname(workspace),
          leaseId,
          command,
          controls.run,
          timeoutMs,
        ).catch((error: unknown) => {
          console.error("workspace marker cleanup failed", error);
        });
      }
    },
    () => !unfinished || !helperFinished,
  ).catch((error: unknown) => {
    if ((unfinished && helperFinished) || error instanceof WorkspaceHelperUnproven)
      controls.retire();
    throw error;
  });
}

async function applyWithSweep(
  controls: WorkspaceLeaseControls,
  request: CommandRequest,
  batch: WorkspaceUpload,
  signal: AbortSignal,
  prepare: PrepareWorkspacePublication | undefined,
): Promise<Awaited<ReturnType<PrepareWorkspacePublication>> | undefined> {
  try {
    return await runWorkspaceHelper(
      { ...request, timeoutMs: controls.timeoutMs },
      batch,
      signal,
      prepare,
    );
  } catch (error) {
    if (!(error instanceof WorkspaceHelperUnproven)) {
      await sweepFailedBatch(controls).catch((sweepError: unknown) => {
        console.error("workspace stage cleanup failed", sweepError);
      });
    }
    throw error;
  }
}

async function sweepFailedBatch(controls: WorkspaceLeaseControls): Promise<void> {
  const { command, leaseId, run, timeoutMs, workspace } = controls;
  const result = await run({
    ...command(helperArguments(controls.launcher, "sweep", dirname(workspace), leaseId)),
    timeoutMs,
    outputMaxBytes: 4096,
  });
  if (result.code !== 0 || result.timedOut)
    throw podmanFailure("Podman workspace stage removal", result);
}

export function workspaceApplier(
  apply: IsolatedBatch,
  remaining: RemainingStorage = () => ({ bytes: unlimited, entries: unlimited }),
): WorkspaceApplier {
  return {
    removeEntries: async (paths, signal): Promise<void> => {
      await apply(workspaceUpload(paths, [], remaining), signal);
    },
    installEntries: async (entries, signal): Promise<void> => {
      await apply(workspaceUpload([], entries, remaining), signal);
    },
    applyBatch: async (paths, entries, signal, prepare): Promise<void> => {
      await apply(workspaceUpload(paths, entries, remaining), signal, prepare);
    },
  };
}

async function whilePaused(
  toggle: (action: "pause" | "unpause") => Promise<void>,
  apply: () => Promise<void>,
  canResume: () => boolean,
): Promise<void> {
  await toggle("pause");
  try {
    await apply();
  } catch (error) {
    // Never let a sandbox writer see incomplete publication or race an unproven worker.
    if (canResume() && !(error instanceof WorkspaceHelperUnproven))
      await toggle("unpause").catch(() => undefined);
    throw error;
  }
  await toggle("unpause");
}
