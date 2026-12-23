import type { GttObservation } from "@llamactl/core/resources/memory";
import type { Database } from "bun:sqlite";

import os from "node:os";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../matrix/types.js";
import type { PerfEngineClient, PerfEngineClock, PerfStreamResult } from "./client.js";
import type { IoByteCounts } from "./normalise.js";
import type { PerfSuiteReaderReasons } from "./readers.js";

import { insertPerfRun } from "../matrix/store.js";
import { CONCURRENCY_LEVELS, PERF_SUITE_NAME } from "./metrics.js";
import {
  normaliseAcceptance,
  normaliseDecodeTps,
  normalisePrefillTps,
  okMetric,
  unavailableMetric,
} from "./normalise.js";

/** Load hooks bracket the engine's model-load window. Each hook MUST
 *  resolve only once the engine can actually serve requests — honour
 *  ModelHostReadiness (packages/core/src/engines/types.ts, issue #220):
 *  e.g. Gufo behind a llama-server shim lists its id on /v1/models
 *  before its weights finish loading. The runner performs no readiness
 *  probe of its own; it trusts the hooks. */
export interface PerfSuiteLoadHooks {
  cold?: () => void | Promise<void>;
  /** Runs untimed after the cold hook and before the warm hook's clock
   *  starts, e.g. to tear the cold boot down, so load_warm_ms brackets only
   *  the warm model-load window. A throw records load_warm_ms as failed. */
  beforeWarm?: () => void | Promise<void>;
  /** Timed as load_warm_ms, but recorded `unavailable` when the cold load
   *  before it threw: a relaunch that follows a failed cold boot is not a
   *  warm load (#521). */
  warm?: () => void | Promise<void>;
}

export interface PerfSuiteReaders {
  io?: () => IoByteCounts | null | Promise<IoByteCounts | null>;
  peakRss?: () => number | null | Promise<number | null>;
  gtt?: () => GttObservation | null | Promise<GttObservation | null>;
}

export interface PerfSuiteOptions {
  run_id: string;
  model_name: string;
  provenance: EvalProvenance;
  client: PerfEngineClient;
  clock: PerfEngineClock;
  slots?: number | null;
  ctx?: number | null;
  load?: PerfSuiteLoadHooks;
  readers?: PerfSuiteReaders;
  readerReasons?: PerfSuiteReaderReasons;
  /** The reason recorded for c2/c4 when slots is unknown. */
  slotsReason?: string;
  /** The reason recorded for load_cold_ms/load_warm_ms when that load hook is absent. */
  loadReason?: string;
  /** The reason recorded for every prefill metric when the suite cannot run prefill. */
  prefillReason?: string;
  decodeTokens?: number;
  concurrencyPromptWords?: number;
  started_at?: string;
  host_machine?: string;
}

interface PerfSuiteRun {
  readonly opts: PerfSuiteOptions;
  readonly clock: PerfEngineClock;
  readonly client: PerfEngineClient;
  readonly decodeTokens: number;
  readonly concurrencyWords: number;
  readonly rows: PerfRunRow[];
  record(name: string, metric: MetricValue): void;
  /** Returns the caught error message, or undefined when fn resolved. */
  step(names: readonly string[], fn: () => Promise<void>): Promise<string | undefined>;
  sampleIo(): Promise<IoSample>;
  sampleIoReason(): string | undefined;
  /** Fold one GTT sample into the in-memory peak (recorded once, at the end). */
  observeGtt(sample: MetricValue): void;
  peakGtt(): MetricValue | undefined;
  sampleGttReason(): string | undefined;
}

const PREFILL_STEPS = [
  { tokens: 4096, metricName: "prefill_4k_tps" },
  { tokens: 16384, metricName: "prefill_16k_tps" },
  { tokens: 32768, metricName: "prefill_32k_tps" },
  { tokens: 65536, metricName: "prefill_64k_tps" },
] as const;

const DECODE_PROMPT = "Summarise the llamactl perf suite in one sentence.";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function validIoSample(sample: IoByteCounts | null): sample is IoByteCounts {
  return (
    sample !== null &&
    Number.isSafeInteger(sample.readBytes) &&
    Number.isSafeInteger(sample.writeBytes) &&
    sample.readBytes >= 0 &&
    sample.writeBytes >= 0
  );
}

type IoSample =
  | { readonly kind: "absent" }
  | { readonly kind: "empty" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "invalid"; readonly value: IoByteCounts }
  | { readonly kind: "sample"; readonly value: IoByteCounts };

function readerErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function gttObservationReason(obs: GttObservation): string {
  if (obs.status === "ok") {
    return `GTT reader returned no sample (status: ok, usedBytes: ${String(obs.usedBytes)})`;
  }
  if (obs.source.trim() !== "") {
    return `GTT reader returned no sample (status: ${obs.status}, source: ${obs.source})`;
  }
  return `GTT reader returned no sample (status: ${obs.status})`;
}

function createPerfSuiteRun(db: Database, opts: PerfSuiteOptions): PerfSuiteRun {
  const recorded = new Set<string>();
  const rows: PerfRunRow[] = [];
  const startedAt = opts.started_at ?? new Date().toISOString();
  const hostMachine = opts.host_machine ?? os.hostname();

  const record = (name: string, metric: MetricValue): void => {
    if (recorded.has(name)) return;
    rows.push(
      insertPerfRun(db, {
        run_id: opts.run_id,
        model_name: opts.model_name,
        suite_name: PERF_SUITE_NAME,
        metric_name: name,
        metric,
        provenance: opts.provenance,
        started_at: startedAt,
        host_machine: hostMachine,
      }),
    );
    recorded.add(name);
  };

  const step = async (
    names: readonly string[],
    fn: () => Promise<void>,
  ): Promise<string | undefined> => {
    try {
      await fn();
      return undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (const name of names) {
        if (!recorded.has(name)) {
          record(name, unavailableMetric(`${name} failed: ${message}`));
        }
      }
      return message;
    }
  };

  const sampleIo = async (): Promise<IoSample> => {
    const io = opts.readers?.io;
    if (io === undefined) return { kind: "absent" };
    try {
      const sample = await io();
      if (sample === null) return { kind: "empty" };
      if (!validIoSample(sample)) return { kind: "invalid", value: sample };
      return { kind: "sample", value: sample };
    } catch (err) {
      return { kind: "failed", message: readerErrorMessage(err) };
    }
  };

  let gttPeak: MetricValue | undefined;
  const observeGtt = (sample: MetricValue): void => {
    gttPeak = peakGttMetric(gttPeak, sample);
  };

  return {
    opts,
    clock: opts.clock,
    client: opts.client,
    decodeTokens: opts.decodeTokens ?? 64,
    concurrencyWords: opts.concurrencyPromptWords ?? 512,
    rows,
    record,
    step,
    sampleIo,
    sampleIoReason: () => opts.readerReasons?.io,
    observeGtt,
    peakGtt: () => gttPeak,
    sampleGttReason: () => opts.readerReasons?.gtt,
  };
}

function wordPrompt(tag: string, words: number): string {
  return `${tag} ${"lorem ".repeat(words - 1)}`;
}

async function runLoadHook(
  run: PerfSuiteRun,
  hookName: "cold" | "warm",
  metricName: string,
  coldFailure?: string,
): Promise<string | undefined> {
  return await run.step([metricName], async () => {
    const hook = run.opts.load?.[hookName];
    if (hook === undefined) {
      run.record(
        metricName,
        unavailableMetric(
          run.opts.loadReason ?? "no load hooks injected (engine not managed by the suite)",
        ),
      );
      return;
    }
    const prepare = hookName === "warm" ? run.opts.load?.beforeWarm : undefined;
    if (prepare !== undefined) await prepare();
    const t0 = run.clock.now();
    await hook();
    // A warm hook that follows a failed cold load relaunches the engine from
    // scratch, so its time brackets cold work: keep it out of load_warm_ms
    // but still let the hook serve the rest of the suite (#521).
    if (coldFailure !== undefined) {
      run.record(
        metricName,
        unavailableMetric(
          `${metricName} is not a warm load: the cold load before it failed: ${coldFailure}`,
        ),
      );
      return;
    }
    const elapsed = run.clock.now() - t0;
    run.record(
      metricName,
      Number.isFinite(elapsed) && elapsed >= 0
        ? okMetric(elapsed)
        : unavailableMetric("non-finite load time"),
    );
  });
}

async function runLoadPhase(run: PerfSuiteRun): Promise<void> {
  const coldFailure = await runLoadHook(run, "cold", "load_cold_ms");
  await runLoadHook(run, "warm", "load_warm_ms", coldFailure);
  run.observeGtt(await readPeakGtt(run.opts.readers, run.opts.readerReasons));
}

// Every path that fails to resolve a context names its cause so a recorded
// `unavailable` prefill metric reads the same as the payload that produced
// it (#521).
function ctxFromModelsPayload(
  payload: unknown,
  modelName: string,
): { readonly ctx: number | null; readonly unknownReason?: string } {
  const data = asRecord(payload)?.["data"];
  if (!Array.isArray(data)) {
    return {
      ctx: null,
      unknownReason: "model context unknown: /v1/models returned no data array",
    };
  }
  const entries = (data as unknown[]).flatMap((item) => {
    const record = asRecord(item);
    return record === null ? [] : [record];
  });
  if (entries.length === 0) {
    return { ctx: null, unknownReason: "model context unknown: /v1/models lists no models" };
  }
  // The entry whose id is modelName, else the only entry when the engine
  // lists exactly one (e.g. a llama-server alias such as "local"). Several
  // entries with no match yield no entry: another served model's context is
  // never borrowed.
  const match = entries.find((entry) => entry["id"] === modelName);
  const entry = match ?? (entries.length === 1 ? entries[0] : undefined);
  if (entry === undefined) {
    return {
      ctx: null,
      unknownReason: `model context unknown: /v1/models lists ${String(entries.length)} models and none has id '${modelName}'`,
    };
  }
  const meta = asRecord(entry["meta"]);
  // meta.n_ctx_train is only an upper bound for the served -c; any
  // overshoot is caught by step isolation when the engine rejects.
  const candidates = [
    entry["context_length"],
    entry["max_model_len"],
    meta?.["n_ctx"],
    meta?.["n_ctx_train"],
  ];
  // A context field counts only as a positive safe integer: a fractional or
  // unsafe value is skipped like a missing one (#521).
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0) {
      return { ctx: candidate };
    }
  }
  const id = typeof entry["id"] === "string" ? entry["id"] : String(entry["id"]);
  return {
    ctx: null,
    unknownReason: `model context unknown: the /v1/models entry '${id}' has no positive context_length, max_model_len, meta.n_ctx or meta.n_ctx_train`,
  };
}

async function resolveModelCtx(
  run: PerfSuiteRun,
): Promise<{ readonly ctx: number | null; readonly unknownReason?: string }> {
  const explicit = run.opts.ctx ?? null;
  if (explicit !== null && explicit > 0) return { ctx: explicit };
  const fromProvenance = run.opts.provenance.ctx;
  if (fromProvenance !== null && fromProvenance > 0) return { ctx: fromProvenance };
  try {
    return ctxFromModelsPayload(await run.client.listModels(), run.opts.model_name);
  } catch (err) {
    return {
      ctx: null,
      unknownReason: `model context unknown: /v1/models failed: ${readerErrorMessage(err)}`,
    };
  }
}

type TokenExactPrompt = { readonly prompt: string } | { readonly reason: string };

// The cause is returned without the metric's label so the two tokenizer
// mismatches read as one reason family at the record site.
async function buildTokenExactPrompt(
  client: PerfEngineClient,
  tokens: number,
): Promise<TokenExactPrompt> {
  const fillerWords = tokens + 16;
  const filler = wordPrompt(`perf-${String(tokens)}`, fillerWords);
  const first = await client.tokenize(filler);
  if (first.length < tokens) {
    return {
      reason: `the tokenizer split a ${String(fillerWords)}-word filler into ${String(first.length)} tokens, fewer than the ${String(tokens)}-token target`,
    };
  }
  const prompt = first
    .slice(0, tokens)
    .map((token) => token.piece)
    .join("");
  const second = await client.tokenize(prompt);
  if (second.length !== tokens) {
    return {
      reason: `the first ${String(tokens)} token pieces re-tokenize to ${String(second.length)} tokens`,
    };
  }
  return { prompt };
}

function prefillMetric(stream: PerfStreamResult, tokens: number): MetricValue {
  if (stream.ttftMs === null) return normalisePrefillTps(stream.final);
  return normalisePrefillTps(stream.final, { promptTokens: tokens, ttftMs: stream.ttftMs });
}

async function runPrefillSize(
  run: PerfSuiteRun,
  ctx: number | null,
  step: { tokens: number; metricName: string },
  ctxUnknownReason: string | undefined,
): Promise<void> {
  const { tokens, metricName } = step;
  // `tokens` counts content tokens only; BOS/special tokens are excluded
  // (the engine's own prompt_tokens count may differ by a few).
  await run.step([metricName], async () => {
    const reason = run.opts.prefillReason;
    if (reason !== undefined) {
      run.record(metricName, unavailableMetric(reason));
      return;
    }
    if (ctx === null) {
      run.record(metricName, unavailableMetric(ctxUnknownReason ?? "model context unknown"));
      return;
    }
    // The token-exact build runs before the context guard so a missing or
    // broken tokenize endpoint reports uniformly across every prefill
    // size instead of being masked by the context bound on large N.
    const built = await buildTokenExactPrompt(run.client, tokens);
    if ("reason" in built) {
      const label = "could not build a token-exact prompt";
      run.record(metricName, unavailableMetric(`${label}: ${built.reason}`));
      return;
    }
    const { prompt } = built;
    if (tokens + run.decodeTokens > ctx) {
      run.record(
        metricName,
        unavailableMetric(`prefill ${String(tokens)} tokens exceeds model context ${String(ctx)}`),
      );
      return;
    }
    const stream = await run.client.streamCompletion({ prompt, maxTokens: 1 });
    if (stream.promptTokens !== null && Math.abs(stream.promptTokens - tokens) > 8) {
      run.record(
        metricName,
        unavailableMetric(
          `engine counted ${String(stream.promptTokens)} prompt tokens for target ${String(tokens)}`,
        ),
      );
      return;
    }
    run.record(metricName, prefillMetric(stream, tokens));
  });
}

async function runPrefillPhase(
  run: PerfSuiteRun,
  modelCtx: { readonly ctx: number | null; readonly unknownReason?: string },
): Promise<void> {
  for (const step of PREFILL_STEPS) {
    await runPrefillSize(run, modelCtx.ctx, step, modelCtx.unknownReason);
    run.observeGtt(await readPeakGtt(run.opts.readers, run.opts.readerReasons));
  }
}

function ttftMetric(ttftMs: number | null): MetricValue {
  if (ttftMs === null || !Number.isFinite(ttftMs) || ttftMs < 0) {
    return unavailableMetric("no streamed token observed");
  }
  return okMetric(ttftMs);
}

async function runDecodePhase(run: PerfSuiteRun): Promise<void> {
  await run.step(["decode_tps", "ttft_ms", "spec_acceptance"], async () => {
    const stream = await run.client.streamChat({
      messages: [{ role: "user", content: DECODE_PROMPT }],
      maxTokens: run.decodeTokens,
    });
    // One generated token has no inter-token interval, so an engine-reported
    // decode rate for it is not a measurement (#521).
    const tokens = stream.completionTokens;
    run.record(
      "decode_tps",
      Number.isFinite(tokens) && tokens >= 2
        ? normaliseDecodeTps(stream.final)
        : unavailableMetric(
            `decode_tps needs at least 2 completion tokens; the decode stream produced ${String(tokens)}`,
          ),
    );
    run.record("ttft_ms", ttftMetric(stream.ttftMs));
    run.record("spec_acceptance", normaliseAcceptance(stream.final));
  });
  run.observeGtt(await readPeakGtt(run.opts.readers, run.opts.readerReasons));
}

async function runConcurrencyLevel(run: PerfSuiteRun, level: number): Promise<void> {
  const metricName = `c${String(level)}_tps`;
  await run.step([metricName], async () => {
    const slots = run.opts.slots ?? null;
    if (level > 1 && slots === null) {
      run.record(
        metricName,
        unavailableMetric(run.opts.slotsReason ?? "engine slots unknown (slot count not provided)"),
      );
      return;
    }
    if (slots !== null && slots < level) {
      run.record(
        metricName,
        unavailableMetric(`engine slots ${String(slots)} < concurrency ${String(level)}`),
      );
      return;
    }
    const prompt = wordPrompt("perf-concurrency", run.concurrencyWords);
    const t0 = run.clock.now();
    const streams = await Promise.all(
      Array.from({ length: level }, () =>
        run.client.streamChat({
          messages: [{ role: "user", content: prompt }],
          maxTokens: run.decodeTokens,
        }),
      ),
    );
    const elapsedSec = (run.clock.now() - t0) / 1000;
    // A stream that ends cleanly with zero completion tokens is a broken
    // serving path, not slow throughput: averaging it in would understate the
    // level, so the whole burst is marked unavailable (#521).
    const empty = streams.filter(
      (stream) => !(Number.isFinite(stream.completionTokens) && stream.completionTokens > 0),
    ).length;
    if (empty > 0) {
      run.record(
        metricName,
        unavailableMetric(
          `${String(empty)} of ${String(level)} concurrent streams produced no completion tokens`,
        ),
      );
      return;
    }
    const totalTokens = streams.reduce((sum, stream) => sum + stream.completionTokens, 0);
    const tps = totalTokens / elapsedSec;
    run.record(
      metricName,
      Number.isFinite(tps) && tps > 0
        ? okMetric(tps)
        : unavailableMetric("no measurable throughput"),
    );
  });
}

async function runConcurrencyPhase(run: PerfSuiteRun): Promise<void> {
  for (const level of CONCURRENCY_LEVELS) {
    await runConcurrencyLevel(run, level);
    run.observeGtt(await readPeakGtt(run.opts.readers, run.opts.readerReasons));
  }
}

function ioReaderReason(io0: IoSample, io1: IoSample, absentReason: string | undefined): string {
  const samples = [io0, io1];
  for (const sample of samples) {
    if (sample.kind === "failed") return `I/O reader failed: ${sample.message}`;
  }
  for (const sample of samples) {
    if (sample.kind === "invalid") {
      const value = sample.value;
      return `I/O reader returned an invalid sample (read_bytes ${String(
        value.readBytes,
      )}, write_bytes ${String(value.writeBytes)}); I/O byte counts must be non-negative safe integers`;
    }
  }
  if (io0.kind !== "absent") return "I/O reader returned no sample";
  return absentReason ?? "no I/O reader for this platform";
}

async function runIoPhase(run: PerfSuiteRun, io0: IoSample): Promise<void> {
  await run.step(["ssd_read_bytes", "ssd_write_bytes"], async () => {
    const io1 = await run.sampleIo();
    if (io0.kind === "sample" && io1.kind === "sample") {
      const readDelta = io1.value.readBytes - io0.value.readBytes;
      const writeDelta = io1.value.writeBytes - io0.value.writeBytes;
      if (readDelta < 0 || writeDelta < 0) {
        run.record(
          "ssd_read_bytes",
          unavailableMetric(
            `I/O counters decreased between the start and end samples (read_bytes ${String(
              io0.value.readBytes,
            )} -> ${String(io1.value.readBytes)}, write_bytes ${String(
              io0.value.writeBytes,
            )} -> ${String(io1.value.writeBytes)}); the sampled process likely restarted`,
          ),
        );
        run.record(
          "ssd_write_bytes",
          unavailableMetric(
            `I/O counters decreased between the start and end samples (read_bytes ${String(
              io0.value.readBytes,
            )} -> ${String(io1.value.readBytes)}, write_bytes ${String(
              io0.value.writeBytes,
            )} -> ${String(io1.value.writeBytes)}); the sampled process likely restarted`,
          ),
        );
        return;
      }
      run.record("ssd_read_bytes", okMetric(readDelta));
      run.record("ssd_write_bytes", okMetric(writeDelta));
      return;
    }
    const reason = ioReaderReason(io0, io1, run.sampleIoReason());
    run.record("ssd_read_bytes", unavailableMetric(reason));
    run.record("ssd_write_bytes", unavailableMetric(reason));
  });
}

type PeakRssSample =
  | { readonly kind: "absent" }
  | { readonly kind: "empty" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "invalid"; readonly value: number }
  | { readonly kind: "sample"; readonly value: number };

async function readPeakRss(readers: PerfSuiteReaders | undefined): Promise<PeakRssSample> {
  const peakRss = readers?.peakRss;
  if (peakRss === undefined) return { kind: "absent" };
  try {
    const value = await peakRss();
    if (value === null) return { kind: "empty" };
    if (Number.isSafeInteger(value) && value > 0) return { kind: "sample", value };
    return { kind: "invalid", value };
  } catch (err) {
    return { kind: "failed", message: readerErrorMessage(err) };
  }
}

function peakRssReason(
  sample: Exclude<PeakRssSample, { kind: "sample" }>,
  absentReason: string | undefined,
): string {
  switch (sample.kind) {
    case "failed":
      return `peak-RSS reader failed: ${sample.message}`;
    case "invalid":
      return `peak-RSS reader returned ${String(
        sample.value,
      )}; a peak RSS must be a positive safe integer byte count`;
    case "empty":
      return "peak-RSS reader returned no sample";
    case "absent":
      return absentReason ?? "no peak-RSS reader";
  }
}

async function readPeakGtt(
  readers: PerfSuiteReaders | undefined,
  readerReasons: PerfSuiteReaderReasons | undefined,
): Promise<MetricValue> {
  const gtt = readers?.gtt;
  if (gtt === undefined) {
    return unavailableMetric(readerReasons?.gtt ?? "GTT counters unavailable");
  }
  try {
    const obs = await gtt();
    // GTT is a shared device counter: recorded as-is, never added to RSS.
    // Like peak RSS and I/O, GTT must be a whole safe byte count (#521).
    if (
      obs !== null &&
      obs.status === "ok" &&
      obs.usedBytes !== null &&
      Number.isSafeInteger(obs.usedBytes) &&
      obs.usedBytes >= 0
    ) {
      return okMetric(obs.usedBytes);
    }
    if (obs === null) {
      return unavailableMetric("GTT reader returned no sample");
    }
    return unavailableMetric(gttObservationReason(obs));
  } catch (err) {
    return unavailableMetric(`GTT reader failed: ${readerErrorMessage(err)}`);
  }
}

async function runMemoryPhase(run: PerfSuiteRun): Promise<void> {
  await run.step(["peak_rss_bytes"], async () => {
    const sample = await readPeakRss(run.opts.readers);
    if (sample.kind === "sample") {
      run.record("peak_rss_bytes", okMetric(sample.value));
      return;
    }
    run.record(
      "peak_rss_bytes",
      unavailableMetric(peakRssReason(sample, run.opts.readerReasons?.peakRss)),
    );
  });
  // record() is first-write-wins, so the peak is folded in memory across
  // every phase and written exactly once here.
  const gttSample = await readPeakGtt(run.opts.readers, run.opts.readerReasons);
  run.observeGtt(gttSample);
  run.record(
    "peak_gtt_bytes",
    run.peakGtt() ?? unavailableMetric(run.sampleGttReason() ?? "GTT counters unavailable"),
  );
}

function peakGttMetric(existing: MetricValue | undefined, candidate: MetricValue): MetricValue {
  if (existing === undefined) return candidate;
  if (existing.status === "ok" && candidate.status === "ok") {
    return okMetric(Math.max(existing.value, candidate.value));
  }
  if (candidate.status !== "ok") return existing;
  return candidate;
}

export async function runPerfSuite(db: Database, opts: PerfSuiteOptions): Promise<PerfRunRow[]> {
  const run = createPerfSuiteRun(db, opts);
  const io0 = await run.sampleIo();
  await runLoadPhase(run);
  const modelCtx = await resolveModelCtx(run);
  await runPrefillPhase(run, modelCtx);
  await runDecodePhase(run);
  await runConcurrencyPhase(run);
  await runIoPhase(run, io0);
  await runMemoryPhase(run);
  return run.rows;
}
