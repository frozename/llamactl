import type { ChatMessage } from "../client.js";

export interface PerfEngineClock {
  now(): number;
}

export interface PerfToken {
  id: number;
  piece: string;
}

export interface PerfCompletionStreamInput {
  prompt: string;
  maxTokens: number;
}

export interface PerfChatStreamInput {
  messages: ChatMessage[];
  maxTokens: number;
  temperature?: number;
  seed?: number;
}

/** `final` carries the last-seen `usage`/`timings` objects merged across
 *  SSE chunks; `ttftMs`/`promptTokens` stay null when the stream never
 *  produced them. */
export interface PerfStreamResult {
  ttftMs: number | null;
  completionTokens: number;
  promptTokens: number | null;
  final: Record<string, unknown>;
}

export interface PerfEngineClient {
  listModels(): Promise<unknown>;
  tokenize(content: string): Promise<PerfToken[]>;
  streamCompletion(input: PerfCompletionStreamInput): Promise<PerfStreamResult>;
  streamChat(input: PerfChatStreamInput): Promise<PerfStreamResult>;
}

export interface PerfEngineClientOptions {
  clock: PerfEngineClock;
  fetchImpl?: typeof fetch;
  tokenizePath?: string;
  model?: string;
}

interface HttpPerfEngineContext {
  readonly root: string;
  readonly clock: PerfEngineClock;
  readonly doFetch: typeof fetch;
  readonly tokenizePath: string;
  readonly model: string | undefined;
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

/** A token count the engine reported, or null unless it is a non-negative safe integer (#521). */
function wholeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

/** True when a streamed error value names nothing: null, a blank string, an
 *  array of detail-less elements, or a record whose values all carry no
 *  detail. Numbers and booleans are detail, so they stay in the JSON. */
function carriesNoErrorDetail(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return (value as unknown[]).every(carriesNoErrorDetail);
  const record = asRecord(value);
  if (record !== null) return Object.values(record).every(carriesNoErrorDetail);
  return false;
}

function streamErrorMessage(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  const record = asRecord(value);
  if (record !== null) {
    const msg = record["message"];
    if (typeof msg === "string") {
      const trimmed = msg.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  // JSON.stringify never yields "" for a parsed value, so the old fallback
  // length guard was unreachable (#521).
  if (carriesNoErrorDetail(value)) return "engine reported an error without a message";
  return JSON.stringify(value);
}

function jsonPostInit(body: Record<string, unknown>): RequestInit & { timeout?: boolean } {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    // Bun's fetch arms every socket with an implicit ~5-minute idle
    // ceiling; `timeout: false` is the only lever that lifts it (same
    // workaround as completeChat in ../client.js).
    timeout: false,
  };
}

async function httpListModels(ctx: HttpPerfEngineContext): Promise<unknown> {
  const init = {
    method: "GET",
    timeout: false,
  } satisfies RequestInit & { timeout?: boolean };
  const resp = await ctx.doFetch(`${ctx.root}/v1/models`, init);
  if (!resp.ok) {
    throw new Error(`listModels HTTP ${String(resp.status)}: ${await resp.text()}`);
  }
  const data: unknown = await resp.json();
  return data;
}

/** Renders a malformed payload value for diagnostics (#521). */
function shown(value: unknown): string {
  if (value === undefined || value === null) return "absent";
  if (typeof value === "number") return String(value);
  return JSON.stringify(value);
}

function parseTokenizePayload(data: unknown, path: string): PerfToken[] {
  const tokens = asRecord(data)?.["tokens"];
  if (!Array.isArray(tokens)) {
    throw new Error(`tokenize at ${path} returned no tokens array`);
  }
  const list: readonly unknown[] = tokens as unknown[];
  const out: PerfToken[] = [];
  let index = 0;
  for (const item of list) {
    const record = asRecord(item);
    if (record === null) {
      // #521: name the cause so a recorded prefill reason says why the token-exact prompt could not be built.
      throw new Error(
        `tokenize at ${path} returned token ${String(index)} as ${shown(item)}, not an {id, piece} record; the engine must honour with_pieces`,
      );
    }
    const id = record["id"];
    const piece = record["piece"];
    if (typeof id !== "number" || typeof piece !== "string") {
      throw new Error(
        `tokenize at ${path} returned token ${String(index)} with id ${shown(id)} and piece ${shown(piece)}; each token needs a numeric id and a string piece`,
      );
    }
    out.push({ id, piece });
    index += 1;
  }
  return out;
}

async function httpTokenize(ctx: HttpPerfEngineContext, content: string): Promise<PerfToken[]> {
  const resp = await ctx.doFetch(
    `${ctx.root}${ctx.tokenizePath}`,
    jsonPostInit({ content, add_special: false, with_pieces: true }),
  );
  if (!resp.ok) {
    throw new Error(`tokenize HTTP ${String(resp.status)} at ${ctx.tokenizePath}`);
  }
  let data: unknown;
  try {
    data = await resp.json();
  } catch (err) {
    throw new Error(
      `tokenize at ${ctx.tokenizePath} returned a non-JSON body: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return parseTokenizePayload(data, ctx.tokenizePath);
}

interface StreamAccumulator {
  ttftMs: number | null;
  deltaCount: number;
  lastUsage: Record<string, unknown> | null;
  lastTimings: Record<string, unknown> | null;
  pendingData: string[];
  sawDone: boolean;
  error: string | null;
}

function createAccumulator(): StreamAccumulator {
  return {
    ttftMs: null,
    deltaCount: 0,
    lastUsage: null,
    lastTimings: null,
    pendingData: [],
    sawDone: false,
    error: null,
  };
}

function firstDeltaText(chunk: Record<string, unknown>): string | null {
  const choices = chunk["choices"];
  if (!Array.isArray(choices)) return null;
  const first = asRecord((choices as unknown[])[0]);
  if (first === null) return null;
  const text = first["text"];
  if (typeof text === "string" && text.length > 0) return text;
  const delta = asRecord(first["delta"]);
  if (delta === null) return null;
  for (const key of ["content", "reasoning_content"] as const) {
    const value = delta[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function handleSsePayload(
  acc: StreamAccumulator,
  payload: string,
  clock: PerfEngineClock,
  start: number,
): void {
  if (payload === "[DONE]") {
    acc.sawDone = true;
    return;
  }
  const chunk = parseJsonRecord(payload);
  if (chunk === null) return;
  const errorValue = chunk["error"];
  if (errorValue !== undefined && errorValue !== null) {
    acc.error ??= streamErrorMessage(errorValue);
    return;
  }
  const usage = asRecord(chunk["usage"]);
  if (usage !== null) acc.lastUsage = usage;
  const timings = asRecord(chunk["timings"]);
  if (timings !== null) acc.lastTimings = timings;
  const text = firstDeltaText(chunk);
  if (text !== null) {
    acc.deltaCount += 1;
    acc.ttftMs ??= clock.now() - start;
  }
}

function handleDataLine(
  acc: StreamAccumulator,
  line: string,
  clock: PerfEngineClock,
  start: number,
): void {
  const payload = line.slice(5).trimStart();
  acc.pendingData.push(payload);
}

function dispatchSseEvent(acc: StreamAccumulator, clock: PerfEngineClock, start: number): void {
  if (acc.pendingData.length === 0) return;
  const payload = acc.pendingData.join("\n").trim();
  acc.pendingData = [];
  handleSsePayload(acc, payload, clock, start);
}

function handleSseLine(
  acc: StreamAccumulator,
  line: string,
  clock: PerfEngineClock,
  start: number,
): void {
  if (line === "") {
    dispatchSseEvent(acc, clock, start);
    return;
  }
  // ASSUMPTION: llama.cpp emits mid-stream errors as an `error: <json>` SSE
  // line; OpenAI-style servers use `data: {"error":...}`.
  if (line.startsWith("error:")) {
    const raw = line.slice(6).trim();
    const parsed = parseJsonRecord(raw);
    const value: unknown = parsed?.["error"] ?? parsed ?? raw;
    acc.error ??= streamErrorMessage(value);
    return;
  }
  if (line.startsWith("data:")) {
    handleDataLine(acc, line, clock, start);
  }
}

async function readEventStream(
  resp: Response,
  clock: PerfEngineClock,
  start: number,
  path: string,
): Promise<PerfStreamResult> {
  const body = resp.body;
  if (body === null) {
    return { ttftMs: null, completionTokens: 0, promptTokens: null, final: {} };
  }
  const acc = createAccumulator();
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const drainLines = (): void => {
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/u, "");
      buffer = buffer.slice(newline + 1);
      handleSseLine(acc, line, clock, start);
      newline = buffer.indexOf("\n");
    }
  };

  while (!acc.sawDone && acc.error === null) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    drainLines();
  }
  if (acc.error === null) {
    // Leftover text (no trailing newline / no [DONE]) is always processed,
    // matching the pre-#521 behaviour; only a captured error skips it.
    buffer += decoder.decode();
    const tail = buffer.replace(/\r$/u, "");
    // An empty tail is a blank line, which handleSseLine treats as the
    // event dispatch boundary, so no length guard is needed.
    handleSseLine(acc, tail, clock, start);
    dispatchSseEvent(acc, clock, start);
  }
  const streamError = acc.error;
  if (streamError !== null) {
    await reader.cancel().catch(() => {
      // ignore cancel failures
    });
    throw new Error(`${path} stream error: ${streamError}`);
  }

  const final: Record<string, unknown> = {};
  if (acc.lastUsage !== null) final["usage"] = acc.lastUsage;
  if (acc.lastTimings !== null) final["timings"] = acc.lastTimings;
  const usage = asRecord(final["usage"]);
  const timings = asRecord(final["timings"]);
  const promptTokens =
    finiteNumber(usage?.["prompt_tokens"]) ?? finiteNumber(timings?.["prompt_n"]);
  const completionTokens = wholeCount(usage?.["completion_tokens"]) ?? acc.deltaCount;
  return { ttftMs: acc.ttftMs, completionTokens, promptTokens, final };
}

async function httpStream(
  ctx: HttpPerfEngineContext,
  path: string,
  body: Record<string, unknown>,
): Promise<PerfStreamResult> {
  const start = ctx.clock.now();
  const resp = await ctx.doFetch(`${ctx.root}${path}`, jsonPostInit(body));
  if (!resp.ok) {
    throw new Error(`${path} HTTP ${String(resp.status)}: ${await resp.text()}`);
  }
  return await readEventStream(resp, ctx.clock, start, path);
}

async function httpStreamCompletion(
  ctx: HttpPerfEngineContext,
  input: PerfCompletionStreamInput,
): Promise<PerfStreamResult> {
  return await httpStream(ctx, "/v1/completions", {
    prompt: input.prompt,
    max_tokens: input.maxTokens,
    stream: true,
    stream_options: { include_usage: true },
    cache_prompt: false,
    temperature: 0,
    ...(ctx.model !== undefined ? { model: ctx.model } : {}),
  });
}

async function httpStreamChat(
  ctx: HttpPerfEngineContext,
  input: PerfChatStreamInput,
): Promise<PerfStreamResult> {
  return await httpStream(ctx, "/v1/chat/completions", {
    messages: input.messages,
    max_tokens: input.maxTokens,
    stream: true,
    stream_options: { include_usage: true },
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.seed !== undefined ? { seed: input.seed } : {}),
    ...(ctx.model !== undefined ? { model: ctx.model } : {}),
  });
}

export interface EngineSlotsProbeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type EngineSlotsProbeResult =
  | { readonly slots: number; readonly reason: null }
  | { readonly slots: null; readonly reason: string };

export type EngineSlotsProbe = (
  baseUrl: string,
  opts?: EngineSlotsProbeOptions,
) => Promise<EngineSlotsProbeResult>;

function positiveSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Reads a llama-server engine's advertised slot count from `GET /props`.
 *  Resolves (never rejects): on any failure it returns `slots: null` with a
 *  reason naming the GET, so `runPerfSuite` can turn it into the c2/c4
 *  unavailable text rather than aborting the whole suite. */
export async function probeEngineSlots(
  baseUrl: string,
  opts: EngineSlotsProbeOptions = {},
): Promise<EngineSlotsProbeResult> {
  const root = baseUrl.replace(/\/+$/u, "");
  const url = `${root}/props`;
  const doFetch = opts.fetchImpl ?? fetch;
  let resp: Response;
  try {
    resp = await doFetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { slots: null, reason: `GET ${url} failed: ${message}; engine slot count unknown` };
  }
  if (!resp.ok) {
    return {
      slots: null,
      reason: `GET ${url} returned HTTP ${String(resp.status)}; engine slot count unknown`,
    };
  }
  let parsed: unknown;
  try {
    parsed = await resp.json();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      slots: null,
      reason: `GET ${url} returned a non-JSON body: ${message}; engine slot count unknown`,
    };
  }
  const raw: unknown = asRecord(parsed)?.["total_slots"];
  if (raw === undefined) {
    return {
      slots: null,
      reason: `GET ${url} carried no total_slots; engine slot count unknown`,
    };
  }
  const slots = positiveSafeInteger(raw);
  if (slots === null) {
    return {
      slots: null,
      reason: `GET ${url} carried total_slots ${JSON.stringify(raw)}, not a positive integer; engine slot count unknown`,
    };
  }
  return { slots, reason: null };
}

export function createHttpPerfEngineClient(
  baseUrl: string,
  options: PerfEngineClientOptions,
): PerfEngineClient {
  const ctx: HttpPerfEngineContext = {
    root: baseUrl.replace(/\/+$/u, ""),
    clock: options.clock,
    doFetch: options.fetchImpl ?? fetch,
    tokenizePath: options.tokenizePath ?? "/tokenize",
    model: options.model,
  };
  return {
    listModels: () => httpListModels(ctx),
    tokenize: (content) => httpTokenize(ctx, content),
    streamCompletion: (input) => httpStreamCompletion(ctx, input),
    streamChat: (input) => httpStreamChat(ctx, input),
  };
}
