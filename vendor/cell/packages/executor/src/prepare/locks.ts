import type { CacheTuple } from "./types.js";

export type Release = () => void;

type Waiter = { readonly exclusive: boolean; readonly grant: () => void };

interface LockState {
  readers: number;
  writing: boolean;
  readonly pending: Waiter[];
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === "string" ? reason : "Lock wait aborted");
}

export class TupleLocks {
  private readonly states = new Map<string, LockState>();

  /** @internal */
  get activeTupleCount(): number {
    return this.states.size;
  }

  shared(tuple: CacheTuple, signal: AbortSignal): Promise<Release> {
    return this.acquire(tuple, signal, false);
  }

  exclusive(tuple: CacheTuple, signal: AbortSignal): Promise<Release> {
    return this.acquire(tuple, signal, true);
  }

  private acquire(tuple: CacheTuple, signal: AbortSignal, exclusive: boolean): Promise<Release> {
    if (signal.aborted) return Promise.reject(abortError(signal));
    const key = [tuple.client, tuple.namespace, tuple.cacheKey].join("\0");
    const state = this.states.get(key) ?? { readers: 0, writing: false, pending: [] };
    this.states.set(key, state);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        state.pending.splice(state.pending.indexOf(waiter), 1);
        reject(abortError(signal));
        this.drain(key, state);
      };
      const waiter: Waiter = {
        exclusive,
        grant: (): void => {
          signal.removeEventListener("abort", onAbort);
          resolve(this.hold(key, state, exclusive));
        },
      };
      state.pending.push(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
      this.drain(key, state);
    });
  }

  private hold(key: string, state: LockState, exclusive: boolean): Release {
    if (exclusive) state.writing = true;
    else state.readers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (exclusive) state.writing = false;
      else state.readers -= 1;
      this.drain(key, state);
    };
  }

  private drain(key: string, state: LockState): void {
    while (!state.writing) {
      const next = state.pending[0];
      if (next === undefined) {
        if (state.readers === 0) this.states.delete(key);
        return;
      }
      if (next.exclusive && state.readers > 0) return;
      state.pending.shift();
      next.grant();
    }
  }
}
