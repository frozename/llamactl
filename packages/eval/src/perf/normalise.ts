import type { MetricValue } from "../matrix/types.js";

export interface IoByteCounts {
  readBytes: number;
  writeBytes: number;
}

export interface PrefillRateFallback {
  promptTokens: number;
  ttftMs: number;
}

export function okMetric(value: number): MetricValue {
  return { value, status: "ok" };
}

export function unavailableMetric(reason: string): MetricValue {
  return { value: null, status: "unavailable", reason };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positiveRate(value: number | null): number | null {
  return value !== null && value > 0 ? value : null;
}

// A measured TTFT is a prefill-rate source too, but only when both of its
// inputs are positive and the prompt-token count is a positive integer; a
// present-but-invalid fallback names its own inputs (#521). Split out of
// normalisePrefillTps to keep its branch budget small.
function fallbackPrefill(fallback: PrefillRateFallback | undefined): {
  rate: number | null;
  problem: string | undefined;
} {
  if (fallback === undefined) return { rate: null, problem: undefined };
  const promptTokens = positiveRate(finiteNumber(fallback.promptTokens));
  const ttftMs = positiveRate(finiteNumber(fallback.ttftMs));
  if (promptTokens !== null && ttftMs !== null) {
    if (isPositiveTokenCount(promptTokens)) {
      return { rate: promptTokens / (ttftMs / 1000), problem: undefined };
    }
    return {
      rate: null,
      problem: `time to first token ${shown(fallback.ttftMs)} ms for ${shown(fallback.promptTokens)} prompt tokens; deriving a prefill rate needs a positive integer prompt token count`,
    };
  }
  return {
    rate: null,
    problem: `time to first token ${shown(fallback.ttftMs)} ms for ${shown(fallback.promptTokens)} prompt tokens; deriving a prefill rate needs both to be positive numbers`,
  };
}

function isTokenCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

// A derived rate divides a token count by a measured duration, so a
// fractional or unsafe token count yields no exact rate; the count must be
// a positive safe integer (#521). Split out of the normalise functions so
// each failure names its own reason at the call site while keeping their
// branch budgets small.
type DerivedRateOutcome =
  | { kind: "fractional-count" }
  | { kind: "not-positive" }
  | { kind: "rate"; rate: number };

function derivedRate(tokens: number | null, ms: number | null): DerivedRateOutcome {
  if (tokens === null || ms === null || tokens <= 0 || ms <= 0) {
    return { kind: "not-positive" };
  }
  if (!isPositiveTokenCount(tokens)) return { kind: "fractional-count" };
  return { kind: "rate", rate: tokens / (ms / 1000) };
}

function isPositiveTokenCount(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export function normaliseAcceptance(payload: unknown): MetricValue {
  const root = asRecord(payload);
  const timings = asRecord(root?.["timings"]);
  const usage = asRecord(root?.["usage"]);
  const gufo = asRecord(usage?.["gufo"]);
  const kapitsa = asRecord(usage?.["kapitsa"]);

  // ASSUMPTION: the Gufo draft fields (usage.draft_tokens /
  // draft_tokens_accepted, also accepted under usage.gufo) are as
  // observed in the prior gufo-glm53-exp bench output — the shape is not
  // documented in-repo. ASSUMPTION: the Kapitsa shape
  // (usage.kapitsa.draft_tokens / draft_tokens_accepted) is assumed to
  // mirror the Gufo shape — also undocumented. Unknown shapes count as
  // unavailable. ASSUMPTION: an engine-reported ratio above 1 is impossible
  // and is recorded as unavailable, never clamped to 1. A partial or
  // malformed source is skipped for later sources; when none yields a ratio,
  // the first such problem is the reason. An accepted-only source (drafted
  // field absent or null) is skipped with a named reason. A later source
  // that reports zero drafted tokens or a ratio above 1 still returns at once.
  const sources: readonly (readonly [unknown, unknown])[] = [
    [timings?.["draft_n"], timings?.["draft_n_accepted"]],
    [usage?.["draft_tokens"], usage?.["draft_tokens_accepted"]],
    [gufo?.["draft_tokens"], gufo?.["draft_tokens_accepted"]],
    [kapitsa?.["draft_tokens"], kapitsa?.["draft_tokens_accepted"]],
  ];
  // A MetricValue ends the scan; a string is a skipped source's problem;
  // undefined is a source with nothing to say.
  const judge = (rawDraft: unknown, rawAccepted: unknown): MetricValue | string | undefined => {
    const draft = finiteNumber(rawDraft);
    const accepted = finiteNumber(rawAccepted);
    if (draft === null) {
      if ((rawDraft === undefined || rawDraft === null) && accepted !== null) {
        return `engine reported ${String(accepted)} accepted draft tokens but no drafted token count`;
      }
      return undefined;
    }
    if (draft === 0) return unavailableMetric("no draft tokens proposed");
    if (!isTokenCount(draft)) {
      return `engine reported ${String(draft)} drafted tokens; a drafted token count must be a non-negative integer`;
    }
    if (accepted === null) {
      return `engine reported ${String(draft)} drafted tokens but no accepted draft token count`;
    }
    if (!isTokenCount(accepted)) {
      return `engine reported ${String(accepted)} accepted draft tokens of ${String(draft)} drafted; an accepted draft token count must be a non-negative integer`;
    }
    if (accepted > draft) {
      return unavailableMetric(
        `engine reported ${String(accepted)} accepted draft tokens of ${String(draft)} drafted; acceptance cannot exceed 1`,
      );
    }
    return okMetric(accepted / draft);
  };
  let firstProblem: string | undefined;
  for (const [rawDraft, rawAccepted] of sources) {
    const verdict = judge(rawDraft, rawAccepted);
    if (typeof verdict === "object") return verdict;
    firstProblem ??= verdict;
  }
  return unavailableMetric(firstProblem ?? "engine reports no draft acceptance");
}

function shown(v: unknown): string {
  if (v === undefined || v === null) return "absent";
  if (typeof v === "number") return String(v);
  return JSON.stringify(v);
}

export function normaliseDecodeTps(payload: unknown): MetricValue {
  const root = asRecord(payload);
  const timings = asRecord(root?.["timings"]);
  const usage = asRecord(root?.["usage"]);
  const gufo = asRecord(usage?.["gufo"]);

  // A present rate field that is not a positive number never blocks a later
  // valid source; the first such problem is the recorded reason (#521).
  let firstProblem: string | undefined;

  const predictedRaw = timings?.["predicted_per_second"];
  const predicted = positiveRate(finiteNumber(predictedRaw));
  if (predicted !== null) return okMetric(predicted);
  if (predictedRaw !== undefined && predictedRaw !== null) {
    firstProblem ??= `engine reported timings.predicted_per_second ${shown(predictedRaw)}; a decode rate must be a positive number`;
  }

  const perSecondRaw = usage?.["completion_tokens_per_second"];
  const perSecond = positiveRate(finiteNumber(perSecondRaw));
  if (perSecond !== null) return okMetric(perSecond);
  if (perSecondRaw !== undefined && perSecondRaw !== null) {
    firstProblem ??= `engine reported usage.completion_tokens_per_second ${shown(perSecondRaw)}; a decode rate must be a positive number`;
  }

  const completionTokensRaw = usage?.["completion_tokens"];
  const completionTokens = finiteNumber(completionTokensRaw);
  const decodeMsRaw = gufo?.["decode_ms"];
  const decodeMs = finiteNumber(decodeMsRaw);
  const derived = derivedRate(completionTokens, decodeMs);
  if (derived.kind === "rate") return okMetric(derived.rate);
  if (derived.kind === "fractional-count") {
    firstProblem ??= `engine reported usage.completion_tokens ${shown(completionTokensRaw)}; deriving a decode rate needs a positive integer completion token count`;
  } else if (gufo !== null && decodeMsRaw !== undefined && decodeMsRaw !== null) {
    firstProblem ??= `engine reported usage.gufo.decode_ms ${shown(decodeMsRaw)} and usage.completion_tokens ${shown(completionTokensRaw)}; deriving a decode rate needs both to be positive numbers`;
  }
  return unavailableMetric(firstProblem ?? "engine reports no decode rate");
}

export function normalisePrefillTps(payload: unknown, fallback?: PrefillRateFallback): MetricValue {
  const root = asRecord(payload);
  const timings = asRecord(root?.["timings"]);
  const usage = asRecord(root?.["usage"]);
  const gufo = asRecord(usage?.["gufo"]);

  // A present rate field that is not a positive number never blocks a later
  // valid source; the first such problem is the recorded reason (#521).
  let firstProblem: string | undefined;

  const promptPerSecondRaw = timings?.["prompt_per_second"];
  const promptPerSecond = positiveRate(finiteNumber(promptPerSecondRaw));
  if (promptPerSecond !== null) return okMetric(promptPerSecond);
  if (promptPerSecondRaw !== undefined && promptPerSecondRaw !== null) {
    firstProblem ??= `engine reported timings.prompt_per_second ${shown(promptPerSecondRaw)}; a prefill rate must be a positive number`;
  }

  const usagePerSecondRaw = usage?.["prompt_tokens_per_second"];
  const usagePerSecond = positiveRate(finiteNumber(usagePerSecondRaw));
  if (usagePerSecond !== null) return okMetric(usagePerSecond);
  if (usagePerSecondRaw !== undefined && usagePerSecondRaw !== null) {
    firstProblem ??= `engine reported usage.prompt_tokens_per_second ${shown(usagePerSecondRaw)}; a prefill rate must be a positive number`;
  }

  const promptTokensRaw = usage?.["prompt_tokens"];
  const promptTokens = finiteNumber(promptTokensRaw);
  const prefillMsRaw = gufo?.["prefill_ms"];
  const prefillMs = finiteNumber(prefillMsRaw);
  const derived = derivedRate(promptTokens, prefillMs);
  if (derived.kind === "rate") return okMetric(derived.rate);
  if (derived.kind === "fractional-count") {
    firstProblem ??= `engine reported usage.prompt_tokens ${shown(promptTokensRaw)}; deriving a prefill rate needs a positive integer prompt token count`;
  } else if (gufo !== null && prefillMsRaw !== undefined && prefillMsRaw !== null) {
    firstProblem ??= `engine reported usage.gufo.prefill_ms ${shown(prefillMsRaw)} and usage.prompt_tokens ${shown(promptTokensRaw)}; deriving a prefill rate needs both to be positive numbers`;
  }

  const measured = fallbackPrefill(fallback);
  if (measured.rate !== null) return okMetric(measured.rate);
  firstProblem ??= measured.problem;
  return unavailableMetric(firstProblem ?? "engine reports no prefill rate");
}

export function parseProcIo(text: string): IoByteCounts | null {
  let readBytes: number | null = null;
  let writeBytes: number | null = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("read_bytes:")) {
      readBytes = parseByteCount(trimmed.slice("read_bytes:".length));
    } else if (trimmed.startsWith("write_bytes:")) {
      writeBytes = parseByteCount(trimmed.slice("write_bytes:".length));
    }
  }
  if (readBytes === null || writeBytes === null) return null;
  return { readBytes, writeBytes };
}

function parseByteCount(raw: string): number | null {
  const trimmed = raw.trim();
  // A blank, signed, hex, or exponent spelling is unparseable and resolves
  // null, never a guessed counter: an unmeasurable metric is never coerced
  // to 0 (#521).
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parseVmHwm(statusText: string): number | null {
  const match = /^VmHWM:\s*(\d+)\s*kB\s*$/m.exec(statusText);
  if (match === null) return null;
  const kb = Number(match[1]);
  if (!Number.isSafeInteger(kb) || kb < 0) return null;
  return kb * 1024;
}

export interface RusageIoInput {
  ri_diskio_bytesread: number;
  ri_diskio_byteswritten: number;
}

// `struct rusage_info_v2` (BSD sys/resource.h) is uuid[16] followed by the
// 16 u64 counters carried by v0/v1, then the two diskio fields:
// ri_diskio_bytesread at 144 and ri_diskio_byteswritten at 152, so the
// whole struct is 16 + 16 * 8 + 2 * 8 = 160 bytes.
export const RUSAGE_INFO_V2 = 2;
export const RUSAGE_INFO_V2_SIZE = 160;
export const RI_DISKIO_BYTESREAD_OFFSET = 144;
export const RI_DISKIO_BYTESWRITTEN_OFFSET = 152;

// `struct rusage_info_v4` (BSD sys/resource.h) is uuid[16] followed by 35 u64
// counters, so the whole struct is 16 + 35 * 8 = 296 bytes. The peak-memory
// counter ri_lifetime_max_phys_footprint is u64 index 28, at 16 + 28 * 8 = 240.
export const RUSAGE_INFO_V4 = 4;
export const RUSAGE_INFO_V4_SIZE = 296;
export const RI_LIFETIME_MAX_PHYS_FOOTPRINT_OFFSET = 240;

/**
 * Decode the disk I/O counters out of a raw `rusage_info_v2` buffer filled by
 * `proc_pid_rusage`. Returns null for a short buffer or a counter too large
 * for an exact JavaScript number.
 */
export function decodeRusageInfoV2Io(buffer: Uint8Array): RusageIoInput | null {
  if (buffer.byteLength < RUSAGE_INFO_V2_SIZE) return null;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const readBytes = view.getBigUint64(RI_DISKIO_BYTESREAD_OFFSET, true);
  const writeBytes = view.getBigUint64(RI_DISKIO_BYTESWRITTEN_OFFSET, true);
  if (readBytes > BigInt(Number.MAX_SAFE_INTEGER) || writeBytes > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return {
    ri_diskio_bytesread: Number(readBytes),
    ri_diskio_byteswritten: Number(writeBytes),
  };
}

/**
 * Decode `ri_lifetime_max_phys_footprint`, the process's lifetime peak physical
 * footprint, out of a raw `rusage_info_v4` buffer filled by `proc_pid_rusage`.
 * Returns null for a short buffer, for a counter the kernel left unset and for
 * a value too large for an exact JavaScript number.
 */
export function decodeRusageInfoV4LifetimeMaxFootprint(buffer: Uint8Array): number | null {
  if (buffer.byteLength < RUSAGE_INFO_V4_SIZE) return null;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const value = view.getBigUint64(RI_LIFETIME_MAX_PHYS_FOOTPRINT_OFFSET, true);
  if (value === 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

export function rusageIo(r: RusageIoInput): IoByteCounts | null {
  const readBytes = r.ri_diskio_bytesread;
  const writeBytes = r.ri_diskio_byteswritten;
  if (
    !Number.isFinite(readBytes) ||
    !Number.isFinite(writeBytes) ||
    readBytes < 0 ||
    writeBytes < 0
  ) {
    return null;
  }
  return { readBytes, writeBytes };
}
