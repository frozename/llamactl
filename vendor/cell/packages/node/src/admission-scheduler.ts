export type AdmissionScheduler = {
  /** Monotonic time in milliseconds. */
  now(): number;
  /** Resolve after ms even without a wake, or sooner when woken. */
  wait(ms: number): Promise<void>;
  wake(): void;
};

export function createScheduler(pollMs = 250): AdmissionScheduler {
  const waiting = new Set<() => void>();
  return {
    now: () => performance.now(),
    wait: (ms) =>
      new Promise((resolve) => {
        const finish = (): void => {
          clearTimeout(timer);
          waiting.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, Math.min(Math.ceil(ms), pollMs, 2_147_483_647));
        waiting.add(finish);
      }),
    wake: (): void => {
      for (const finish of waiting) finish();
    },
  };
}
