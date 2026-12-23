import { SyncQuota } from "./sync-errors.js";
import { rejectMalformedTar } from "./tar-fields.js";
import { maxArchiveWireBytes } from "./transfer-limits.js";

export const tarBlockBytes = 512;

/** Single-use cursor over one source iterator. */
export class TarStream {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array(0);
  private readonly signal: AbortSignal | undefined;
  private offset = 0;
  bytes = 0;

  constructor(source: AsyncIterable<Uint8Array>, signal?: AbortSignal) {
    this.signal = signal;
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async pull(): Promise<IteratorResult<Uint8Array>> {
    const signal = this.signal;
    if (signal === undefined) return await this.iterator.next();
    signal.throwIfAborted();
    let abort = (): void => undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      abort = (): void => {
        reject(new Error("Archive read aborted"));
      };
      signal.addEventListener("abort", abort, { once: true });
    });
    const next = async (): Promise<IteratorResult<Uint8Array>> => await this.iterator.next();
    try {
      return await Promise.race([next(), stopped]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private async refill(): Promise<boolean> {
    const result = await this.pull();
    if (result.done === true) return false;
    const chunk = result.value;
    if (!(chunk instanceof Uint8Array) || chunk.length === 0) rejectMalformedTar();
    this.bytes += chunk.length;
    if (this.bytes > maxArchiveWireBytes) throw new SyncQuota();
    this.chunk = chunk;
    this.offset = 0;
    return true;
  }

  async take(length: number): Promise<Uint8Array> {
    this.signal?.throwIfAborted();
    const result = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      if (this.offset === this.chunk.length && !(await this.refill())) rejectMalformedTar();
      const count = Math.min(length - filled, this.chunk.length - this.offset);
      result.set(this.chunk.subarray(this.offset, this.offset + count), filled);
      this.offset += count;
      filled += count;
    }
    return result;
  }

  async readTrailingZeroBlocks(): Promise<void> {
    while (this.offset !== this.chunk.length || (await this.refill())) {
      const block = await this.take(tarBlockBytes);
      if (block.some((byte) => byte !== 0)) rejectMalformedTar();
    }
  }

  close(): void {
    // An async generator can queue return behind a stalled next. Cleanup must not delay termination.
    try {
      void Promise.resolve(this.iterator.return?.()).catch(() => undefined);
    } catch {
      // A cleanup failure must not replace the read result.
    }
  }
}
