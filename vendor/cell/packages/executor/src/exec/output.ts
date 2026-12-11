import { setImmediate } from "node:timers/promises";

import type { ExecClock, ExecOptions, IsolationChild } from "./types.js";

const DRAIN_MS = 100;
export class ExecOutput {
  private readonly options: ExecOptions;
  private readonly writeStderr: (bytes: Uint8Array, count: number) => void;
  private readonly flushStderr: () => void;
  private readonly failed = Promise.withResolvers<undefined>();
  private readonly cancelReads: (() => void)[] = [];
  private draining = Promise.resolve();
  private remaining: number;
  private sealed = false;
  private broken = false;

  constructor(
    options: ExecOptions,
    writeStderr = (bytes: Uint8Array, count: number): void => {
      if (count > 0) options.stderr(bytes.subarray(0, count));
    },
    flushStderr = (): void => undefined,
  ) {
    this.options = options;
    this.remaining = options.args.outputMaxBytes;
    this.writeStderr = writeStderr;
    this.flushStderr = flushStderr;
  }

  get failure(): Promise<void> {
    return this.failed.promise;
  }

  attach(child: IsolationChild): void {
    if (this.sealed) {
      void child.stdout.cancel().catch(() => undefined);
      void child.stderr.cancel().catch(() => undefined);
      return;
    }
    this.draining = Promise.all([
      this.read(child.stdout, (bytes, count) => {
        if (count > 0) {
          this.options.stdout(bytes.subarray(0, count));
        }
      }),
      this.read(child.stderr, this.writeStderr, this.flushStderr),
    ]).then(() => undefined);
  }

  private async read(
    stream: ReadableStream<Uint8Array>,
    write: (bytes: Uint8Array, count: number) => void,
    onEnd?: () => void,
  ): Promise<void> {
    try {
      const reader = stream.getReader();
      this.cancelReads.push(() => {
        void reader.cancel().catch(() => undefined);
      });
      let chunks = 0;
      for (let item = await reader.read(); !item.done && !this.sealed; item = await reader.read()) {
        const count = Math.min(item.value.length, this.remaining);
        this.remaining -= count;
        write(item.value, count);
        chunks += 1;
        if (chunks % 32 === 0) {
          // An always-readable pipe must not monopolize the event loop past a deadline.
          await setImmediate();
        }
      }
      if (!this.sealed) {
        onEnd?.();
      }
    } catch {
      this.broken = true;
      this.failed.resolve(undefined);
    }
  }

  async drain(clock: ExecClock): Promise<boolean> {
    const expired = Promise.withResolvers<undefined>();
    const cancel = clock.schedule(DRAIN_MS, () => {
      expired.resolve(undefined);
    });
    await Promise.race([this.draining, expired.promise]);
    cancel();
    this.sealed = true;
    // Some backends cannot guarantee that cancelling a read settles the underlying pipe.
    for (const stop of this.cancelReads) {
      stop();
    }
    this.flushStderr();
    return !this.broken;
  }

  get outputLimited(): boolean {
    return this.remaining === 0;
  }
}
