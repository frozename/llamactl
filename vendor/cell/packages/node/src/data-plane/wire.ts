import type { ReadableStreamDefaultReader } from "node:stream/web";

import { type RequestHeader, RequestHeaderSchema } from "@cell/contract";

export const maxLineBytes = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lf = 10;
const defaultReadDeadlineMs = 60_000;
const defaultBodyMinBytesPerSecond = 1024 * 1024;
const defaultBodyRateGraceMs = 5_000;

export class ReadDeadlineExceeded extends Error {}

class Bytes {
  private data = new Uint8Array(0);
  private length = 0;
  private readonly cap: number;

  constructor(cap: number) {
    this.cap = cap;
  }

  append(chunk: Uint8Array): boolean {
    const needed = this.length + chunk.length;
    if (needed > this.cap) return false;
    if (needed > this.data.length) {
      const grown = new Uint8Array(
        Math.min(this.cap, Math.max(4096, needed, 2 * this.data.length)),
      );
      grown.set(this.data);
      this.data = grown;
    }
    this.data.set(chunk, this.length);
    this.length = needed;
    return true;
  }

  value(): Uint8Array {
    return this.data.subarray(0, this.length);
  }
}

export class RequestPipe {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly readDeadlineMs: number;
  private readonly bodyMinBytesPerSecond: number;
  private readonly bodyRateGraceMs: number;
  private pending: Uint8Array | undefined;

  constructor(
    stdin: ReadableStream<Uint8Array>,
    readDeadlineMs = defaultReadDeadlineMs,
    bodyMinBytesPerSecond = defaultBodyMinBytesPerSecond,
    bodyRateGraceMs = defaultBodyRateGraceMs,
  ) {
    this.reader = stdin.getReader();
    this.readDeadlineMs = readDeadlineMs;
    this.bodyMinBytesPerSecond = bodyMinBytesPerSecond;
    this.bodyRateGraceMs = bodyRateGraceMs;
  }

  header(): Promise<string | undefined> {
    return this.withDeadline((end) => this.readHeader(end));
  }

  private async readHeader(end: number): Promise<string | undefined> {
    const line = new Bytes(maxLineBytes);
    for (;;) {
      const chunk = await this.readBefore(end);
      if (chunk.done) return undefined;
      // Inspect only the allowed header and one delimiter byte, never scan into the body.
      const lfIndex = chunk.value.subarray(0, maxLineBytes - line.value().length + 1).indexOf(lf);
      if (lfIndex === -1) {
        if (!line.append(chunk.value)) return undefined;
        continue;
      }
      if (!line.append(chunk.value.subarray(0, lfIndex))) return undefined;
      this.pending = chunk.value.subarray(lfIndex + 1);
      return utf8.decode(line.value());
    }
  }

  body(length: number): Promise<Uint8Array | undefined> {
    return this.withDeadline((end) => this.readBodyWithinRate(length, end));
  }

  private async readBodyWithinRate(length: number, end: number): Promise<Uint8Array | undefined> {
    const start = performance.now();
    const progress = { received: this.pending?.length ?? 0 };
    const violation = Promise.withResolvers<never>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = (): void => {
      if (progress.received >= length) return;
      const required = Math.min(
        length,
        (this.bodyMinBytesPerSecond * (performance.now() - start - this.bodyRateGraceMs)) / 1000,
      );
      if (progress.received < required) {
        violation.reject(new ReadDeadlineExceeded());
        return;
      }
      // Next instant at which the current byte count would drop below the rate floor.
      timer = setTimeout(
        check,
        Math.max(
          0,
          start +
            this.bodyRateGraceMs +
            ((progress.received + 1) * 1000) / this.bodyMinBytesPerSecond -
            performance.now(),
        ),
      );
    };
    timer = setTimeout(check, this.bodyRateGraceMs);
    try {
      return await Promise.race([this.readBody(length, end, progress), violation.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readBody(
    length: number,
    end: number,
    progress: { received: number },
  ): Promise<Uint8Array | undefined> {
    let offset = this.pending?.length ?? 0;
    if (offset > length) return undefined;
    progress.received = offset;
    const body = new Uint8Array(length);
    if (this.pending !== undefined) body.set(this.pending);
    this.pending = undefined;
    for (;;) {
      const chunk = await this.readBefore(end);
      if (chunk.done) return offset === length ? body : undefined;
      if (chunk.value.length > length - offset) return undefined;
      body.set(chunk.value, offset);
      offset += chunk.value.length;
      progress.received = offset;
    }
  }

  private async readBefore(
    end: number,
  ): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
    const chunk = await this.reader.read();
    // A continuously readable stream can keep the timer from running.
    if (performance.now() >= end) throw new ReadDeadlineExceeded();
    return chunk;
  }

  private async withDeadline<T>(read: (end: number) => Promise<T>): Promise<T> {
    const end = performance.now() + this.readDeadlineMs;
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      timeout.reject(new ReadDeadlineExceeded());
    }, this.readDeadlineMs);
    try {
      return await Promise.race([read(end), timeout.promise]);
    } catch (error) {
      if (error instanceof ReadDeadlineExceeded) {
        // Transport cancellation must not extend the deadline.
        void this.reader.cancel().catch(() => undefined);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    this.reader.releaseLock();
  }
}

function isMember(json: string, end: number): boolean {
  let next = end;
  while (/\s/.test(json[next] ?? "")) next++;
  return json[next] === ":";
}

function stringEnd(text: string, start: number, delimiter: RegExp): number {
  delimiter.lastIndex = start + 1;
  for (let match = delimiter.exec(text); match !== null; match = delimiter.exec(text)) {
    if (match[0] === '"') return delimiter.lastIndex;
    delimiter.lastIndex++;
  }
  throw new TypeError("Invalid JSON string");
}

/** Call only after JSON.parse has checked grammar; track decoded names, not raw spellings. */
export function uniqueJsonKeys(json: string, outerOnly: boolean): boolean {
  const stack: (Set<unknown> | undefined)[] = [];
  const token = /["{}[\]]/g;
  const delimiter = /["\\]/g;
  for (let match = token.exec(json); match !== null; match = token.exec(json)) {
    switch (match[0]) {
      case "{":
        stack.push(!outerOnly || stack.length === 0 ? new Set() : undefined);
        break;
      case "[":
        stack.push(undefined);
        break;
      case "}":
      case "]":
        stack.pop();
        break;
      default: {
        const end = stringEnd(json, match.index, delimiter);
        token.lastIndex = end;
        const object = stack.at(-1);
        if (object === undefined || !isMember(json, end)) break;
        const key: unknown = JSON.parse(json.slice(match.index, end));
        if (object.has(key)) return false;
        object.add(key);
      }
    }
  }
  return true;
}

export async function readHeader(
  pipe: RequestPipe,
  command: string,
): Promise<
  | {
      readonly json: string;
      readonly header: RequestHeader;
    }
  | undefined
> {
  try {
    const json = await pipe.header();
    if (json === undefined) return undefined;
    const decoded: unknown = JSON.parse(json);
    const parsed = RequestHeaderSchema.safeParse(decoded);
    if (!parsed.success || parsed.data.verb !== command || !uniqueJsonKeys(json, true))
      return undefined;
    return { json, header: parsed.data };
  } catch {
    return undefined;
  }
}
