const LF = 0x0a;
const encoder = new TextEncoder();
const sshPrefixes = ["\\", "@@SANDBOX-", "sandbox-exec: "].map((prefix) => encoder.encode(prefix));

type Sink = (bytes: Uint8Array) => void;

export class StderrLines {
  private readonly write: Sink;
  private marker: Uint8Array | undefined;
  private matched = 0;
  private retained = 0;
  private atStart = true;

  constructor(write: Sink) {
    this.write = write;
  }

  get needsSeparator(): boolean {
    return !this.atStart;
  }

  private consumePrefix(bytes: Uint8Array, retain: boolean): number {
    let index = 0;
    while (index < bytes.length && this.atStart) {
      const byte = bytes[index];
      // Each SSH prefix starts with a different byte, so there is at most one candidate.
      const marker = this.marker ?? sshPrefixes.find((prefix) => prefix[0] === byte);
      if (marker === undefined || byte !== marker[this.matched]) {
        this.finish();
        break;
      }
      this.marker = marker;
      this.matched += 1;
      if (retain) {
        this.retained = this.matched;
      }
      index += 1;
      if (this.matched === marker.length) {
        this.write(Uint8Array.of(0x5c));
        this.finish();
      }
    }
    return index;
  }

  private writePart(bytes: Uint8Array, endsLine: boolean): void {
    const consumed = this.atStart ? this.consumePrefix(bytes, true) : 0;
    if (consumed < bytes.length) {
      this.write(bytes.subarray(consumed));
      this.atStart = false;
    }
    this.atStart ||= endsLine;
  }

  private pushRetained(bytes: Uint8Array): void {
    let start = 0;
    while (start < bytes.length) {
      const lf = bytes.indexOf(LF, start);
      const end = lf === -1 ? bytes.length : lf + 1;
      this.writePart(bytes.subarray(start, end), lf !== -1);
      start = end;
    }
  }

  push(bytes: Uint8Array, count: number): void {
    if (count > 0) {
      this.pushRetained(bytes.subarray(0, count));
    }
    if (this.marker !== undefined && count < bytes.length) {
      // Discarded bytes may finish classifying a line, but must never reach the sink.
      this.consumePrefix(bytes.subarray(count), false);
    }
  }

  finish(): void {
    if (this.marker !== undefined) {
      this.write(this.marker.slice(0, this.retained));
      this.marker = undefined;
      this.matched = 0;
      this.retained = 0;
      this.atStart = false;
    }
  }
}
