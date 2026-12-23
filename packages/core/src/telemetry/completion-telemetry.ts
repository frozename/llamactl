/**
 * Normalises one completion's engine-reported counters into a record whose
 * fields are each `ok` with a source path or `unavailable` with a reason,
 * never a guessed zero.
 *
 * Input is the engine-side payload: the OpenAI chat-completions body or SSE
 * stream an engine returns (usage, llama.cpp timings, gufo and kapitsa draft
 * fields), before core translates it for /v1/messages or /v1/responses.
 * `ingress` records the client API only; it does not change which keys are
 * read. Client-facing Anthropic or Responses usage (input_tokens,
 * output_tokens) is not mapped and reads as unavailable.
 */

export type TelemetryRuntime =
  | "llamacpp"
  | "gufo"
  | "omlx"
  | "kapitsa"
  | "libosmos"
  | "strata"
  | "unknown";

export type TelemetryIngress = "chat" | "completions" | "messages" | "responses" | "worker-rpc";

export type TelemetryAbort = "client" | "preempted";

export type TelemetryField =
  | { status: "ok"; value: number; source: string }
  | { status: "unavailable"; reason: string };

export interface CompletionTelemetryTags {
  logicalModel?: string;
  clientEffort?: string;
  effectiveEffort?: string;
}

export interface CompletionTelemetryContext {
  runtime: string;
  ingress: TelemetryIngress;
  reasoning?: CompletionTelemetryTags;
  npuAssist?: boolean;
  aborted?: TelemetryAbort;
}

export type TelemetryTerminationReason =
  | "stop"
  | "length"
  | "tool_calls"
  | "content_filter"
  | "cancelled"
  | "preempted"
  | "error"
  | "unknown";

export interface CompletionTelemetryTermination {
  reason: TelemetryTerminationReason;
  raw?: string;
}

export interface CompletionTelemetryRecord {
  runtime: TelemetryRuntime;
  ingress: TelemetryIngress;
  promptTokens: TelemetryField;
  cachedPromptTokens: TelemetryField;
  completionTokens: TelemetryField;
  reasoningTokens: TelemetryField;
  draftProposed: TelemetryField;
  draftAccepted: TelemetryField;
  npuAssist: TelemetryField;
  termination: CompletionTelemetryTermination;
  tags: CompletionTelemetryTags;
}

export interface CompletionTelemetryAccumulator {
  /** Takes decoded SSE text in any chunking; a frame may span several pushes. */
  push(chunk: string): void;
  finish(abort?: TelemetryAbort): CompletionTelemetryRecord;
}

export function normaliseTelemetryRuntime(value: string): TelemetryRuntime {
  switch (value) {
    case "llamacpp":
    case "gufo":
    case "omlx":
    case "kapitsa":
    case "libosmos":
    case "strata":
      return value;
    default:
      return "unknown";
  }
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

function isTokenCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function tokenCount(value: unknown): number | null {
  const number = finiteNumber(value);
  return number !== null && isTokenCount(number) ? number : null;
}

function okField(value: number, source: string): TelemetryField {
  return { status: "ok", value, source };
}

function unavailableField(reason: string): TelemetryField {
  return { status: "unavailable", reason };
}

interface TokenCandidate {
  value: unknown;
  source: string;
}

function firstTokenField(candidates: readonly TokenCandidate[], reason: string): TelemetryField {
  for (const candidate of candidates) {
    const value = tokenCount(candidate.value);
    if (value !== null) return okField(value, candidate.source);
  }
  return unavailableField(reason);
}

function promptTokens(
  usage: Record<string, unknown> | null,
  timings: Record<string, unknown> | null,
): TelemetryField {
  return firstTokenField(
    [
      { value: usage?.["prompt_tokens"], source: "usage.prompt_tokens" },
      { value: timings?.["prompt_n"], source: "timings.prompt_n" },
    ],
    "engine reports no prompt token count",
  );
}

function cachedPromptTokens(
  usage: Record<string, unknown> | null,
  timings: Record<string, unknown> | null,
): TelemetryField {
  const promptDetails = asRecord(usage?.["prompt_tokens_details"]);
  return firstTokenField(
    [
      { value: timings?.["cache_n"], source: "timings.cache_n" },
      {
        value: promptDetails?.["cached_tokens"],
        source: "usage.prompt_tokens_details.cached_tokens",
      },
    ],
    "engine reports no cached prompt token count",
  );
}

function completionTokens(usage: Record<string, unknown> | null): TelemetryField {
  return firstTokenField(
    [{ value: usage?.["completion_tokens"], source: "usage.completion_tokens" }],
    "engine reports no completion token count",
  );
}

function reasoningTokens(usage: Record<string, unknown> | null): TelemetryField {
  const completionDetails = asRecord(usage?.["completion_tokens_details"]);
  return firstTokenField(
    [
      {
        value: completionDetails?.["reasoning_tokens"],
        source: "usage.completion_tokens_details.reasoning_tokens",
      },
    ],
    "engine reports no reasoning token count",
  );
}

interface DraftSource {
  proposed: number | null;
  proposedAbsent: boolean;
  accepted: number | null;
  proposedSource: string;
  acceptedSource: string;
}

function draftSource(
  parent: Record<string, unknown> | null,
  proposedKey: string,
  acceptedKey: string,
  proposedSource: string,
  acceptedSource: string,
): DraftSource {
  const rawProposed = parent?.[proposedKey];
  return {
    proposed: finiteNumber(rawProposed),
    proposedAbsent: rawProposed === undefined || rawProposed === null,
    accepted: finiteNumber(parent?.[acceptedKey]),
    proposedSource,
    acceptedSource,
  };
}

function draftSources(root: Record<string, unknown> | null): DraftSource[] {
  const timings = asRecord(root?.["timings"]);
  const usage = asRecord(root?.["usage"]);
  const gufo = asRecord(usage?.["gufo"]);
  const kapitsa = asRecord(usage?.["kapitsa"]);
  return [
    draftSource(
      timings,
      "draft_n",
      "draft_n_accepted",
      "timings.draft_n",
      "timings.draft_n_accepted",
    ),
    draftSource(
      usage,
      "draft_tokens",
      "draft_tokens_accepted",
      "usage.draft_tokens",
      "usage.draft_tokens_accepted",
    ),
    draftSource(
      gufo,
      "draft_tokens",
      "draft_tokens_accepted",
      "usage.gufo.draft_tokens",
      "usage.gufo.draft_tokens_accepted",
    ),
    draftSource(
      kapitsa,
      "draft_tokens",
      "draft_tokens_accepted",
      "usage.kapitsa.draft_tokens",
      "usage.kapitsa.draft_tokens_accepted",
    ),
  ];
}

function unavailableDraftCounts(
  reason: string,
): Pick<CompletionTelemetryRecord, "draftProposed" | "draftAccepted"> {
  return {
    draftProposed: unavailableField(reason),
    draftAccepted: unavailableField(reason),
  };
}

function acceptedOnlyProblem(accepted: number): string {
  return `engine reported ${String(accepted)} accepted draft tokens but no drafted token count`;
}

function malformedDraftProblem(draft: number): string {
  return `engine reported ${String(draft)} drafted tokens; a drafted token count must be a non-negative integer`;
}

function malformedAcceptedProblem(accepted: number, draft: number): string {
  return `engine reported ${String(accepted)} accepted draft tokens of ${String(draft)} drafted; an accepted draft token count must be a non-negative integer`;
}

function impossibleAcceptanceProblem(accepted: number, draft: number): string {
  return `engine reported ${String(accepted)} accepted draft tokens of ${String(draft)} drafted; acceptance cannot exceed 1`;
}

type DraftEvaluation =
  | { kind: "skip" }
  | { kind: "problem"; reason: string }
  | { kind: "done"; draftProposed: TelemetryField; draftAccepted: TelemetryField };

function evaluateDraftSource(source: DraftSource): DraftEvaluation {
  const draft = source.proposed;
  if (draft === null) {
    if (source.proposedAbsent && source.accepted !== null) {
      return { kind: "problem", reason: acceptedOnlyProblem(source.accepted) };
    }
    return { kind: "skip" };
  }
  if (draft === 0) {
    return { kind: "done", ...unavailableDraftCounts("no draft tokens proposed") };
  }
  if (!isTokenCount(draft)) return { kind: "problem", reason: malformedDraftProblem(draft) };
  const accepted = source.accepted;
  if (accepted === null) {
    return {
      kind: "problem",
      reason: `engine reported ${String(draft)} drafted tokens but no accepted draft token count`,
    };
  }
  if (!isTokenCount(accepted)) {
    return { kind: "problem", reason: malformedAcceptedProblem(accepted, draft) };
  }
  if (accepted > draft) {
    return {
      kind: "done",
      ...unavailableDraftCounts(impossibleAcceptanceProblem(accepted, draft)),
    };
  }
  return {
    kind: "done",
    draftProposed: okField(draft, source.proposedSource),
    draftAccepted: okField(accepted, source.acceptedSource),
  };
}

function normaliseDraftCounts(
  root: Record<string, unknown> | null,
): Pick<CompletionTelemetryRecord, "draftProposed" | "draftAccepted"> {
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
  let firstProblem: string | undefined;
  for (const source of draftSources(root)) {
    const evaluation = evaluateDraftSource(source);
    if (evaluation.kind === "skip") continue;
    if (evaluation.kind === "problem") {
      firstProblem ??= evaluation.reason;
      continue;
    }
    return {
      draftProposed: evaluation.draftProposed,
      draftAccepted: evaluation.draftAccepted,
    };
  }
  return unavailableDraftCounts(firstProblem ?? "engine reports no draft acceptance");
}

function firstChoice(root: Record<string, unknown> | null): Record<string, unknown> | null {
  const choices = root?.["choices"];
  if (!Array.isArray(choices)) return null;
  return asRecord(choices[0]);
}

function rawFinishReason(root: Record<string, unknown> | null): unknown {
  const choice = firstChoice(root);
  const delta = asRecord(root?.["delta"]);
  return (
    choice?.["finish_reason"] ??
    choice?.["stop_reason"] ??
    root?.["finish_reason"] ??
    root?.["stop_reason"] ??
    delta?.["stop_reason"]
  );
}

function terminationForRaw(raw: unknown, hasError: boolean): CompletionTelemetryTermination {
  if (typeof raw !== "string") {
    return hasError ? { reason: "error" } : { reason: "unknown" };
  }
  switch (raw) {
    case "stop":
    case "end_turn":
    case "stop_sequence":
      return { reason: "stop" };
    case "length":
    case "max_tokens":
      return { reason: "length" };
    case "tool_calls":
    case "function_call":
    case "tool_use":
      return { reason: "tool_calls" };
    case "content_filter":
      return { reason: "content_filter" };
    case "cancelled":
      return { reason: "cancelled" };
    case "preempted":
      return { reason: "preempted" };
    case "error":
      return { reason: "error" };
    default:
      return { reason: "unknown", raw };
  }
}

function hasErrorField(record: Record<string, unknown> | null): boolean {
  const error = record?.["error"];
  return error !== undefined && error !== null;
}

function normaliseTermination(
  root: Record<string, unknown> | null,
  aborted: TelemetryAbort | undefined,
): CompletionTelemetryTermination {
  if (aborted === "client") return { reason: "cancelled" };
  if (aborted === "preempted") return { reason: "preempted" };
  return terminationForRaw(rawFinishReason(root), hasErrorField(root));
}

function copyTags(tags: CompletionTelemetryTags | undefined): CompletionTelemetryTags {
  const copied: CompletionTelemetryTags = {};
  if (tags?.logicalModel !== undefined) copied.logicalModel = tags.logicalModel;
  if (tags?.clientEffort !== undefined) copied.clientEffort = tags.clientEffort;
  if (tags?.effectiveEffort !== undefined) copied.effectiveEffort = tags.effectiveEffort;
  return copied;
}

function npuAssistField(value: boolean | undefined): TelemetryField {
  if (value === undefined) return unavailableField("npu assist state was not provided");
  return okField(value ? 1 : 0, "ctx.npuAssist");
}

export function normaliseCompletionTelemetry(
  payload: unknown,
  ctx: CompletionTelemetryContext,
): CompletionTelemetryRecord {
  const root = asRecord(payload);
  const usage = asRecord(root?.["usage"]);
  const timings = asRecord(root?.["timings"]);
  const draft = normaliseDraftCounts(root);
  return {
    runtime: normaliseTelemetryRuntime(ctx.runtime),
    ingress: ctx.ingress,
    promptTokens: promptTokens(usage, timings),
    cachedPromptTokens: cachedPromptTokens(usage, timings),
    completionTokens: completionTokens(usage),
    reasoningTokens: reasoningTokens(usage),
    draftProposed: draft.draftProposed,
    draftAccepted: draft.draftAccepted,
    npuAssist: npuAssistField(ctx.npuAssist),
    termination: normaliseTermination(root, ctx.aborted),
    tags: copyTags(ctx.reasoning),
  };
}

const SSE_FRAME_SEPARATOR = /\r?\n\r?\n/;

// Matches the worker RPC's 1 MiB per-event cap. A telemetry-bearing frame is
// a few KiB; this bounds what an engine that never ends a frame can make the
// accumulator hold.
const MAX_PENDING_FRAME_CHARS = 1024 * 1024;

// "\r\n\r" is the longest prefix of a separator that one chunk can end on.
const PARTIAL_SEPARATOR_CHARS = 3;

// llama.cpp sends a mid-stream failure as an `error: <json>` line, not a data
// line; OpenAI-style servers send `data: {"error": ...}` instead.
function sseFrameHasErrorLine(frameText: string): boolean {
  return frameText.split(/\r?\n/).some((line) => line.startsWith("error:"));
}

function sseFrameData(frameText: string): string | null {
  const dataLines = frameText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart());
  if (dataLines.length === 0) return null;
  const data = dataLines.join("\n");
  return data.length === 0 || data.trim() === "[DONE]" ? null : data;
}

function parseSseFrame(frameText: string): Record<string, unknown> | null {
  const data = sseFrameData(frameText);
  if (data === null) return null;
  try {
    const parsed: unknown = JSON.parse(data);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

function nestedRecord(
  record: Record<string, unknown> | null,
  key: string,
): Record<string, unknown> | null {
  return asRecord(record?.[key]);
}

function eventUsage(event: Record<string, unknown>): Record<string, unknown> | null {
  const response = nestedRecord(event, "response");
  return nestedRecord(event, "usage") ?? nestedRecord(response, "usage");
}

function eventTimings(event: Record<string, unknown>): Record<string, unknown> | null {
  const response = nestedRecord(event, "response");
  return nestedRecord(event, "timings") ?? nestedRecord(response, "timings");
}

function eventFinishReason(event: Record<string, unknown>): string | null {
  const choice = firstChoice(event);
  const delta = nestedRecord(event, "delta");
  const raw =
    choice?.["finish_reason"] ??
    choice?.["stop_reason"] ??
    event["finish_reason"] ??
    event["stop_reason"] ??
    delta?.["stop_reason"];
  return typeof raw === "string" ? raw : null;
}

export function createCompletionTelemetryAccumulator(
  ctx: CompletionTelemetryContext,
): CompletionTelemetryAccumulator {
  const context: CompletionTelemetryContext = {
    ...ctx,
    ...(ctx.reasoning === undefined ? {} : { reasoning: { ...ctx.reasoning } }),
  };
  let usage: Record<string, unknown> | null = null;
  let timings: Record<string, unknown> | null = null;
  let finishReason: string | null = null;
  // Only that an error arrived is kept; its body may echo request content.
  let sawError = false;
  let pending = "";
  // Set once an oversized frame is dropped, so its tail, which arrives
  // before the next separator, is dropped too.
  let discarding = false;

  const captureEvent = (event: Record<string, unknown> | null): void => {
    if (event === null) return;
    usage = eventUsage(event) ?? usage;
    timings = eventTimings(event) ?? timings;
    finishReason = eventFinishReason(event) ?? finishReason;
    if (hasErrorField(event)) sawError = true;
  };

  const captureFrame = (frame: string): void => {
    if (discarding) {
      discarding = false;
      return;
    }
    if (sseFrameHasErrorLine(frame)) sawError = true;
    captureEvent(parseSseFrame(frame));
  };

  return {
    push(chunk: string): void {
      const frames = (pending + chunk).split(SSE_FRAME_SEPARATOR);
      pending = frames.pop() ?? "";
      for (const frame of frames) captureFrame(frame);
      if (pending.length > MAX_PENDING_FRAME_CHARS) {
        // Keep the end so a separator split across this push and the next is
        // still found; the kept characters go with the dropped tail.
        pending = pending.slice(-PARTIAL_SEPARATOR_CHARS);
        discarding = true;
      }
    },

    finish(abort?: TelemetryAbort): CompletionTelemetryRecord {
      // An engine may close the stream without the last frame's blank line;
      // a truncated JSON object never parses, so reading the remainder is safe.
      captureFrame(pending);
      pending = "";
      discarding = false;
      const payload: Record<string, unknown> = {};
      if (usage !== null) payload["usage"] = usage;
      if (timings !== null) payload["timings"] = timings;
      if (finishReason !== null) payload["choices"] = [{ finish_reason: finishReason }];
      if (sawError) payload["error"] = true;
      const effectiveAbort = abort ?? context.aborted;
      return normaliseCompletionTelemetry(payload, {
        ...context,
        ...(effectiveAbort === undefined ? {} : { aborted: effectiveAbort }),
      });
    },
  };
}
