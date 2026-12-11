import type { DependencyPreparer, IsolationUnit, WorkspaceApplier } from "@cell/executor";

interface LeaseControls {
  readonly spawn: (
    options: Parameters<IsolationUnit["spawn"]>[0],
    assertOpen: () => void,
  ) => ReturnType<IsolationUnit["spawn"]>;
  readonly knowsExec: (execId: string) => boolean;
  readonly stop: (execId: string | undefined, release: () => Promise<void>) => Promise<void>;
  readonly release: () => Promise<void>;
  readonly dependencies?: (assertOpen: () => void) => DependencyPreparer;
  readonly applier: (assertOpen: () => void) => WorkspaceApplier;
}

export function leaseHandle(controls: LeaseControls): IsolationUnit {
  let closed = false;
  let released = false;
  let pendingRelease: Promise<void> | undefined;
  const assertOpen = (): void => {
    if (closed) throw new Error("isolation lease is closed");
  };
  const targetsKnownExec = (execId: string | undefined): boolean =>
    execId === undefined || controls.knowsExec(execId);
  const cleanup = async (): Promise<void> => {
    if (released) return;
    closed = true;
    pendingRelease ??= controls
      .release()
      .then(() => {
        released = true;
      })
      .finally(() => {
        pendingRelease = undefined;
      });
    await pendingRelease;
  };
  return {
    spawn: async (options) => await controls.spawn(options, assertOpen),
    kill: async (execId): Promise<void> => {
      if (pendingRelease !== undefined) {
        if (targetsKnownExec(execId)) await pendingRelease;
        return;
      }
      assertOpen();
      if (!targetsKnownExec(execId)) return;
      await controls.stop(execId, cleanup);
    },
    cleanup,
    workspaceApplier: controls.applier(assertOpen),
    ...(controls.dependencies === undefined
      ? {}
      : { dependencies: controls.dependencies(assertOpen) }),
  };
}
