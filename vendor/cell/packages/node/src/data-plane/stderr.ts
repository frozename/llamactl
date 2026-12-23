const encoder = new TextEncoder();
const markers = ["\\", "@@SANDBOX-", "sandbox-exec: "].map((marker) => encoder.encode(marker));
const lf = 10;

export class ChildStderr {
  private readonly write: (bytes: Uint8Array) => void;
  private atStart = true;
  private marker: Uint8Array | undefined;
  private matched = 0;

  constructor(write: (bytes: Uint8Array) => void) {
    this.write = write;
  }

  private prefix(bytes: Uint8Array, start: number, end: number): number {
    let offset = start;
    this.marker ??= markers.find((marker) => marker[0] === bytes[offset]);
    const marker = this.marker;
    if (marker !== undefined) {
      while (offset < end && bytes[offset] === marker[this.matched]) {
        this.matched++;
        offset++;
        if (this.matched === marker.length) {
          this.write(Uint8Array.of(92));
          break;
        }
      }
      if (offset === end && this.matched !== marker.length) return offset;
    }
    this.flushPrefix();
    return offset;
  }

  private flushPrefix(): void {
    if (this.marker !== undefined && this.matched !== 0) {
      this.write(this.marker.slice(0, this.matched));
    }
    this.matched = 0;
    this.marker = undefined;
    this.atStart = false;
  }

  push(bytes: Uint8Array): void {
    for (let start = 0; start < bytes.length;) {
      const next = bytes.indexOf(lf, start);
      const end = next === -1 ? bytes.length : next + 1;
      const offset = this.atStart ? this.prefix(bytes, start, end) : start;
      if (offset < end) this.write(bytes.subarray(offset, end));
      if (next !== -1) this.atStart = true;
      start = end;
    }
  }

  finish(): void {
    if (this.matched !== 0) this.flushPrefix();
    if (!this.atStart) this.write(Uint8Array.of(lf));
  }
}
