const MAX_COUNTER_DIGITS = 20;

function stripSuffix(value: Uint8Array, suffix: Uint8Array): Uint8Array | undefined {
  if (value.byteLength < suffix.byteLength) return undefined;
  const offset = value.byteLength - suffix.byteLength;
  for (let index = 0; index < suffix.byteLength; index += 1) {
    if (value[offset + index] !== suffix[index]) return undefined;
  }
  return value.slice(0, offset);
}

function parseCounter(value: Uint8Array): number | undefined {
  if (value.byteLength === 0 || value.byteLength > MAX_COUNTER_DIGITS) return undefined;
  let result = 0;
  for (const byte of value) {
    if (byte < 48 || byte > 57) return undefined;
    result = result * 10 + byte - 48;
  }
  return result;
}

function extractMetrics(
  value: Uint8Array,
  marker: string | undefined,
): { readonly stderr: Uint8Array; readonly cpuS: number; readonly peakRssKiB: number } {
  if (marker === undefined) return { stderr: value, cpuS: 0, peakRssKiB: 0 };
  const prefix = new TextEncoder().encode(`\n${marker}:metrics:`);
  let start = value.byteLength - prefix.byteLength;
  while (start >= 0 && !prefix.every((byte, index) => value[start + index] === byte)) start -= 1;
  if (start < 0 || value[value.byteLength - 1] !== 10)
    return { stderr: value, cpuS: 0, peakRssKiB: 0 };
  const values = value.subarray(start + prefix.byteLength, value.byteLength - 1);
  const separator = values.indexOf(58);
  if (separator < 0 || separator !== values.lastIndexOf(58))
    return { stderr: value, cpuS: 0, peakRssKiB: 0 };
  const cpuUsec = parseCounter(values.subarray(0, separator));
  const peakBytes = parseCounter(values.subarray(separator + 1));
  if (cpuUsec === undefined || peakBytes === undefined)
    return { stderr: value, cpuS: 0, peakRssKiB: 0 };
  return {
    stderr: value.slice(0, start),
    cpuS: cpuUsec / 1_000_000,
    peakRssKiB: Math.floor(peakBytes / 1024),
  };
}

export class MetricsTail {
  cpuS = 0;
  peakRssKiB = 0;
  closed = false;
  private tail = new Uint8Array();
  private finalized = false;
  private readonly window: number;
  private readonly marker: string | undefined;
  private readonly closedMarker: string | undefined;

  constructor(marker?: string, closedMarker?: string) {
    this.marker = marker;
    this.closedMarker = closedMarker;
    this.window =
      (marker === undefined
        ? 0
        : new TextEncoder().encode(`\n${marker}:metrics:`).byteLength +
          MAX_COUNTER_DIGITS * 2 +
          2) +
      (closedMarker === undefined ? 0 : new TextEncoder().encode(`\n${closedMarker}\n`).byteLength);
  }

  push(chunk: Uint8Array): Uint8Array {
    if (this.finalized) return new Uint8Array();
    const combined = new Uint8Array(this.tail.byteLength + chunk.byteLength);
    combined.set(this.tail);
    combined.set(chunk, this.tail.byteLength);
    const emitted = Math.max(0, combined.byteLength - this.window);
    this.tail = combined.slice(emitted);
    return combined.slice(0, emitted);
  }

  finish(): Uint8Array {
    if (this.finalized) return new Uint8Array();
    this.finalized = true;
    const extracted = extractMetrics(this.tail, this.marker);
    this.tail = new Uint8Array();
    this.cpuS = extracted.cpuS;
    this.peakRssKiB = extracted.peakRssKiB;
    const suffix =
      this.closedMarker === undefined
        ? undefined
        : new TextEncoder().encode(`\n${this.closedMarker}\n`);
    const stripped = suffix === undefined ? undefined : stripSuffix(extracted.stderr, suffix);
    this.closed = stripped !== undefined;
    return stripped ?? extracted.stderr;
  }
}
