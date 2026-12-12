import type { ExecClock } from "./types.js";

const MAX_DELAY_MS = 2_147_483_647;

export const systemClock: ExecClock = {
  now: () => performance.now(),
  schedule(ms, callback) {
    const timer = setTimeout(callback, ms);
    return () => {
      clearTimeout(timer);
    };
  },
};

export function scheduleDeadline(
  clock: ExecClock,
  start: number,
  durationMs: number,
  expired: () => void,
): () => void {
  let cancel = arm();
  function arm(): () => void {
    const remaining = durationMs - (clock.now() - start);
    if (remaining <= 0) {
      expired();
      return () => undefined;
    }
    // Longer native delays can wrap or fire early. Keep the monotonic deadline authoritative.
    return clock.schedule(Math.min(MAX_DELAY_MS, Math.ceil(remaining)), () => {
      cancel = arm();
    });
  }
  return () => {
    cancel();
  };
}
