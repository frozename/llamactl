import type { ManagedCapacitySample } from "@llamactl/core/resources/managed-capacity";

export const QUIET_SWAP_WINDOW_MS = 1_000;
export const QUIET_SWAP_PENDING = "SwapIoWindowPending";
const MAX_GAP_MS = 5_000;

type Reading = NonNullable<ManagedCapacitySample["swapIo"]> & {
  source: ManagedCapacitySample["source"];
  observedAtMs: number;
  swapUsedBytes: number;
};

function swapReading(sample: ManagedCapacitySample, nowMs: number): Reading | undefined {
  const { swapIo, swapUsedBytes, observedAtMs } = sample;
  if (
    swapIo === undefined ||
    (sample.source === "darwin-vm" && !swapIo.bootSessionId) ||
    swapUsedBytes === null ||
    ![swapIo.inPages, swapIo.outPages, swapUsedBytes].every(
      (count) => Number.isSafeInteger(count) && count >= 0,
    ) ||
    !Number.isFinite(swapIo.monotonicAtMs) ||
    swapIo.monotonicAtMs < 0 ||
    observedAtMs > nowMs ||
    nowMs - observedAtMs > MAX_GAP_MS
  )
    return undefined;
  return { ...swapIo, source: sample.source, observedAtMs, swapUsedBytes };
}

export class QuietSwapWindow {
  private last: Reading | undefined;
  private quietSinceMs = 0;

  clear(): void {
    this.last = undefined;
  }

  check(sample: ManagedCapacitySample, nowMs: number): string | undefined {
    const reading = swapReading(sample, nowMs);
    const last = this.last;
    this.last = reading;
    if (
      reading === undefined ||
      (last !== undefined &&
        (reading.source !== last.source ||
          reading.bootSessionId !== last.bootSessionId ||
          reading.monotonicAtMs <= last.monotonicAtMs ||
          reading.observedAtMs < last.observedAtMs ||
          reading.inPages < last.inPages ||
          reading.outPages < last.outPages))
    ) {
      this.clear();
      return "SwapIoUnknown";
    }
    if (
      last === undefined ||
      reading.monotonicAtMs - last.monotonicAtMs > MAX_GAP_MS ||
      reading.observedAtMs - last.observedAtMs > MAX_GAP_MS
    ) {
      this.quietSinceMs = reading.monotonicAtMs;
      return QUIET_SWAP_PENDING;
    }
    if (reading.inPages > last.inPages || reading.outPages > last.outPages) {
      this.quietSinceMs = reading.monotonicAtMs;
      return "SwapIoActive";
    }
    if (reading.swapUsedBytes > last.swapUsedBytes) {
      this.quietSinceMs = reading.monotonicAtMs;
      return "SwapUsedGrew";
    }
    return reading.monotonicAtMs - this.quietSinceMs >= QUIET_SWAP_WINDOW_MS
      ? undefined
      : QUIET_SWAP_PENDING;
  }
}
