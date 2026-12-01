export interface IdleProfileWindow {
  from: string;
  to: string;
  signal: AbortSignal;
  expectedOperationId?: string;
  deadlineMs?: number;
  claimBeforeMs?: number;
}

export interface OwnerAdmissionPause {
  signal: AbortSignal;
  isCurrent(): boolean;
  release(): void;
}

export interface OwnerActivity {
  shutdown: AbortSignal;
  allowDemand(): boolean;
  tryPause(
    verifyIngress: () => boolean,
    proveInitialIdle: () => boolean,
  ): OwnerAdmissionPause | undefined;
  stop(): void;
}

export function createOwnerActivity(interruptPauseOnDemand = true): OwnerActivity {
  let current: AbortController | undefined;
  const shutdown = new AbortController();
  return {
    shutdown: shutdown.signal,
    allowDemand(): boolean {
      if (current === undefined) return !shutdown.signal.aborted;
      // Demand can cancel a transition without reopening admission
      // while its owner is still settling an actuator.
      if (interruptPauseOnDemand) current.abort();
      return false;
    },
    tryPause(verifyIngress, proveInitialIdle): OwnerAdmissionPause | undefined {
      if (shutdown.signal.aborted || current !== undefined) return undefined;
      const held = new AbortController();
      current = held;
      const ownsPause = (): boolean => current === held && !held.signal.aborted;
      const isCurrent = (): boolean => {
        if (!ownsPause()) return false;
        try {
          if (verifyIngress() && ownsPause()) return true;
        } catch {
          // An unavailable journal or ingress proof cannot authorize motion.
        }
        held.abort();
        return false;
      };
      const release = (): void => {
        if (current !== held) return;
        current = undefined;
        held.abort();
      };
      try {
        if (proveInitialIdle() && isCurrent())
          return Object.freeze({ signal: held.signal, isCurrent, release });
      } catch {
        // The initial persisted state may be unreadable.
      }
      release();
      return undefined;
    },
    stop(): void {
      shutdown.abort();
      current?.abort();
    },
  };
}
