/**
 * Feature-capability contracts for the unified router (P0.2, design §4.1–4.2).
 * A route advertises what it can do; a request derives what it needs; the
 * pure check produces typed rejection reasons. Pure module — no I/O.
 */
import { z } from "zod";

import type { QUALIFICATION_STAGES } from "../schemas.js";

export const InferenceOperationSchema = z.enum(["generate", "embed", "count-tokens"]);
export type InferenceOperation = z.infer<typeof InferenceOperationSchema>;

export const IngressProtocolSchema = z.enum([
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
]);
export type IngressProtocol = z.infer<typeof IngressProtocolSchema>;

export const StreamingModeSchema = z.enum(["none", "buffered", "sse"]);
export type StreamingMode = z.infer<typeof StreamingModeSchema>;

export const ModalitySchema = z.enum(["text", "image", "audio", "document"]);
export type Modality = z.infer<typeof ModalitySchema>;

export const RouteCapabilitiesSchema = z.object({
  operations: z.array(InferenceOperationSchema).min(1),
  protocols: z.array(IngressProtocolSchema).min(1),
  streaming: StreamingModeSchema,
  modalities: z.array(ModalitySchema).min(1),
  tools: z.boolean(),
  structuredOutput: z.boolean(),
  tokenCounting: z.boolean(),
  cancellation: z.boolean(),
  sessions: z.boolean(),
});
export type RouteCapabilities = z.infer<typeof RouteCapabilitiesSchema>;

export const RequiredFeaturesSchema = z.object({
  operation: InferenceOperationSchema,
  protocol: IngressProtocolSchema,
  stream: z.boolean(),
  modalities: z.array(ModalitySchema),
  tools: z.boolean(),
  structuredOutput: z.boolean(),
  session: z.boolean(),
  cancellation: z.boolean(),
});
export type RequiredFeatures = z.infer<typeof RequiredFeaturesSchema>;

export const CapabilityRejectionSchema = z.discriminatedUnion("reason", [
  z.object({ reason: z.literal("unsupported-operation"), operation: InferenceOperationSchema }),
  z.object({ reason: z.literal("unsupported-protocol"), protocol: IngressProtocolSchema }),
  z.object({
    reason: z.literal("unsupported-streaming"),
    requested: z.literal("sse"),
    offered: StreamingModeSchema,
  }),
  z.object({ reason: z.literal("unsupported-modality"), modality: ModalitySchema }),
  z.object({ reason: z.literal("unsupported-tools") }),
  z.object({ reason: z.literal("unsupported-structured-output") }),
  z.object({ reason: z.literal("unsupported-token-counting") }),
  z.object({ reason: z.literal("unsupported-cancellation") }),
  z.object({ reason: z.literal("unsupported-session") }),
  // #518: an experimental-qualified candidate dropped from non-pinned selection.
  z.object({ reason: z.literal("experimental-excluded") }),
  // #280 D-2: an exact pin of a catalog row declared unavailable.
  z.object({
    reason: z.literal("model-unavailable"),
    availabilityReason: z.string().min(1),
  }),
]);
export type CapabilityRejection = z.infer<typeof CapabilityRejectionSchema>;

/**
 * Route label carrying a qualification stage (#518). A value of
 * "experimental" marks the route experimental.
 */
export const QUALIFICATION_LABEL = "llamactl.io/qualification";

export type QualificationStage = (typeof QUALIFICATION_STAGES)[number];

/**
 * True when a route is flagged experimental — either by the catalog join
 * (`qualificationStage`, keyed by the route's rel/model id) or by an
 * explicit `llamactl.io/qualification: experimental` label (#518).
 * `qualificationStage` is carried as a plain string on route shapes so
 * peer snapshots and hand-built routes can hold raw label values; catalog
 * rows and advertisements validate against QUALIFICATION_STAGES at their
 * own boundaries.
 */
export function isExperimentalRoute(route: {
  readonly labels?: Readonly<Record<string, string>>;
  readonly qualificationStage?: string;
}): boolean {
  return (
    route.qualificationStage === "experimental" ||
    route.labels?.[QUALIFICATION_LABEL] === "experimental"
  );
}

/**
 * True when a route carries the degraded stage without being experimental
 * (#518). The experimental guard is not redundant: a route can hold a
 * `qualificationStage: "degraded"` join result next to an explicit
 * `llamactl.io/qualification: experimental` label, and experimental wins.
 * Peer routes need no extra handling because `peerRouteStage` maps a peer
 * `degraded` label to "degraded" or "experimental" only.
 */
export function isDegradedRoute(route: {
  readonly labels?: Readonly<Record<string, string>>;
  readonly qualificationStage?: string;
}): boolean {
  return !isExperimentalRoute(route) && route.qualificationStage === "degraded";
}

/**
 * Legacy route-order tier (#518): experimental 2, degraded 1, healthy 0.
 * Lower sorts first, so healthy leads, then degraded, then experimental.
 * `orderedProxyRoutes` and `compareDeployments` order on this tier so the
 * legacy proxy and the route catalog stay in parity.
 */
export function legacyQualificationTier(route: {
  readonly labels?: Readonly<Record<string, string>>;
  readonly qualificationStage?: string;
}): 0 | 1 | 2 {
  if (isExperimentalRoute(route)) return 2;
  return isDegradedRoute(route) ? 1 : 0;
}

/**
 * What the legacy forwarding path will attempt today. The proxy forwards
 * OpenAI/Anthropic/Responses bodies verbatim (translating the latter two),
 * streams SSE, cancels on client disconnect, and carries oMLX session
 * handles — so a legacy-derived advertisement may admit all of it.
 */
function freezeCapabilities<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) freezeCapabilities(nested);
    Object.freeze(value);
  }
  return value;
}

export const LEGACY_PROXY_CAPABILITIES: RouteCapabilities = freezeCapabilities({
  operations: ["generate", "embed", "count-tokens"],
  protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  streaming: "sse",
  modalities: ["text", "image", "audio", "document"],
  tools: true,
  structuredOutput: true,
  tokenCounting: true,
  cancellation: true,
  sessions: true,
});

/**
 * What the libosmos forwarding path serves today (osmos-api 934b51b9).
 * tools/api/main.c serves only GET /health, GET /v1/models and POST
 * /v1/chat/completions — no /v1/embeddings and no /tokenize.  The
 * llamactl proxy translates Messages and Responses to chat, so all
 * three protocols stay.  request.c never reads response_format or the
 * llama-server top-level grammar/json_schema.  The deepseek41 and
 * qwen4exp dialects are text-only.  tools stays true
 * because tool_choice auto is accepted (request.c refuses any other
 * tool_choice — 'tool_choice: auto only'), and RouteCapabilities does
 * not model forced or required tool_choice, so the legacy and unified
 * proxy path refuses them with unsupported-tool-choice before
 * forwarding (openaiProxy libosmosCapabilityRefusal).  Sessions and
 * cancellation are proxy-side, the same as legacy.
 */
export const LIBOSMOS_PROXY_CAPABILITIES: RouteCapabilities = freezeCapabilities({
  operations: ["generate"],
  protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  streaming: "sse",
  modalities: ["text"],
  tools: true,
  structuredOutput: false,
  tokenCounting: false,
  cancellation: true,
  sessions: true,
});

/** Return the proxy capability surface for an engine name. */
export function proxyCapabilitiesForEngine(engine: string): RouteCapabilities {
  return engine === "libosmos" ? LIBOSMOS_PROXY_CAPABILITIES : LEGACY_PROXY_CAPABILITIES;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const PART_MODALITY: Record<string, Modality> = {
  image_url: "image",
  image: "image",
  input_image: "image",
  input_audio: "audio",
  audio: "audio",
  input_file: "document",
  document: "document",
  file: "document",
};

const TOOL_PART_TYPES = new Set([
  "tool_use",
  "tool_result",
  "function_call",
  "function_call_output",
]);

const TOOL_INPUT_PART_TYPES = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);

function pushDescendantsOfPart(record: Record<string, unknown>, stack: unknown[]): void {
  const type = record["type"];
  // #557: `input` on a tool-call block is the tool's JSON arguments, not a
  // content part — a `type: "file"`/`"image"` argument must not mark a
  // text-only route such as libosmos as unsupported-modality.
  if (typeof type === "string" && TOOL_INPUT_PART_TYPES.has(type)) {
    for (const [key, value] of Object.entries(record)) {
      if (key !== "input") stack.push(value);
    }
    return;
  }
  stack.push(...Object.values(record));
}

function scanForModalities(root: unknown, found: Set<Modality>): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === null || typeof item !== "object") continue;
    if (Array.isArray(item)) {
      stack.push(...(item as unknown[]));
      continue;
    }
    const record = item as Record<string, unknown>;
    const type = record["type"];
    const modality = typeof type === "string" ? PART_MODALITY[type] : undefined;
    if (modality !== undefined) found.add(modality);
    pushDescendantsOfPart(record, stack);
  }
}

function scanForToolParts(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === null || typeof item !== "object") continue;
    if (Array.isArray(item)) {
      stack.push(...(item as unknown[]));
      continue;
    }
    const record = item as Record<string, unknown>;
    const type = record["type"];
    if (typeof type === "string" && TOOL_PART_TYPES.has(type)) return true;
    stack.push(...Object.values(record));
  }
  return false;
}

function modalitiesFromBody(body: Record<string, unknown>): Set<Modality> {
  const found = new Set<Modality>(["text"]);
  scanForModalities(body["messages"], found);
  // Responses API carries its content parts under `input` instead of
  // `messages`; Anthropic shares the `messages` key already scanned above.
  scanForModalities(body["input"], found);
  const declared = body["modalities"];
  if (Array.isArray(declared)) {
    for (const m of declared as unknown[]) {
      const modality = ModalitySchema.safeParse(m);
      if (modality.success && modality.data !== "text") found.add(modality.data);
    }
  }
  return found;
}

function bodyRequestsTools(body: Record<string, unknown>): boolean {
  const tools = body["tools"];
  if (Array.isArray(tools) && tools.length > 0) return true;
  const functions = body["functions"];
  if (Array.isArray(functions) && functions.length > 0) return true;
  const toolChoice = body["tool_choice"];
  if (
    toolChoice !== undefined &&
    toolChoice !== "none" &&
    !(isRecord(toolChoice) && toolChoice["type"] === "none")
  ) {
    return true;
  }
  return scanForToolParts(body["messages"]) || scanForToolParts(body["input"]);
}

function bodyRequestsLlamaServerStructuredOutput(body: Record<string, unknown>): boolean {
  const grammar = body["grammar"];
  if (typeof grammar === "string" && grammar.trim() !== "") return true;
  const jsonSchema = body["json_schema"];
  return jsonSchema !== undefined && jsonSchema !== null;
}

function requestsFormat(format: unknown): boolean {
  return isRecord(format) && typeof format["type"] === "string" && format["type"] !== "text";
}

function bodyRequestsStructuredOutput(body: Record<string, unknown>): boolean {
  // llama-server accepts top-level `grammar` (GBNF) and `json_schema` on
  // /v1/chat/completions as constrained decoding. A route without
  // structuredOutput (libosmos: osmos-api never reads them) must be rejected
  // so unified routing falls through to a llamacpp arm. Anthropic Messages
  // carries structured output as output_config.format (the deprecated
  // output_format has the same shape), and osmos-api 934b51b9 request.c never
  // reads it, so the libosmos legacy gate (openaiProxy libosmosCapabilityRefusal
  // passes the raw Anthropic body) and unified routing refuse it or fall
  // through. Part of #557.
  if (bodyRequestsLlamaServerStructuredOutput(body)) return true;
  if (requestsFormat(body["response_format"])) return true;
  // Responses API nests the format under text.format.
  const text = body["text"];
  if (isRecord(text) && requestsFormat(text["format"])) return true;
  if (requestsFormat(body["output_format"])) return true;
  const outputConfig = body["output_config"];
  return isRecord(outputConfig) && requestsFormat(outputConfig["format"]);
}

function bodyRequestsSession(body: Record<string, unknown>): boolean {
  return typeof body["session_id"] === "string" || typeof body["sessionId"] === "string";
}

export function deriveRequestFeatures(input: {
  operation: InferenceOperation;
  ingressProtocol: IngressProtocol;
  stream: boolean;
  hasSession?: boolean;
  nativeBody?: unknown;
}): RequiredFeatures {
  const body = isRecord(input.nativeBody) ? input.nativeBody : {};
  return {
    operation: input.operation,
    protocol: input.ingressProtocol,
    stream: input.stream,
    modalities: [...modalitiesFromBody(body)],
    tools: bodyRequestsTools(body),
    structuredOutput: bodyRequestsStructuredOutput(body),
    session: input.hasSession ?? bodyRequestsSession(body),
    cancellation: true,
  };
}

const FLAG_REJECTIONS: {
  req: "tools" | "structuredOutput" | "session" | "cancellation";
  cap: "tools" | "structuredOutput" | "sessions" | "cancellation";
  rejection: CapabilityRejection;
}[] = [
  { req: "tools", cap: "tools", rejection: { reason: "unsupported-tools" } },
  {
    req: "structuredOutput",
    cap: "structuredOutput",
    rejection: { reason: "unsupported-structured-output" },
  },
  { req: "session", cap: "sessions", rejection: { reason: "unsupported-session" } },
  { req: "cancellation", cap: "cancellation", rejection: { reason: "unsupported-cancellation" } },
];

function checkShapeCapabilities(
  required: RequiredFeatures,
  capabilities: RouteCapabilities,
): CapabilityRejection | null {
  if (!capabilities.operations.includes(required.operation)) {
    return { reason: "unsupported-operation", operation: required.operation };
  }
  if (required.operation === "count-tokens" && !capabilities.tokenCounting) {
    return { reason: "unsupported-token-counting" };
  }
  if (!capabilities.protocols.includes(required.protocol)) {
    return { reason: "unsupported-protocol", protocol: required.protocol };
  }
  if (required.stream && capabilities.streaming === "none") {
    return { reason: "unsupported-streaming", requested: "sse", offered: capabilities.streaming };
  }
  for (const modality of required.modalities) {
    if (!capabilities.modalities.includes(modality)) {
      return { reason: "unsupported-modality", modality };
    }
  }
  return null;
}

export function checkRouteCapabilities(
  required: RequiredFeatures,
  capabilities: RouteCapabilities,
): CapabilityRejection | null {
  const shape = checkShapeCapabilities(required, capabilities);
  if (shape !== null) return shape;
  for (const flag of FLAG_REJECTIONS) {
    if (required[flag.req] && !capabilities[flag.cap]) return flag.rejection;
  }
  return null;
}

export function filterCandidatesByCapabilities<C>(
  required: RequiredFeatures,
  candidates: readonly C[],
  capabilities: (candidate: C) => RouteCapabilities,
): {
  eligible: C[];
  rejected: { candidate: C; rejection: CapabilityRejection }[];
} {
  const eligible: C[] = [];
  const rejected: { candidate: C; rejection: CapabilityRejection }[] = [];
  for (const candidate of candidates) {
    const rejection = checkRouteCapabilities(required, capabilities(candidate));
    if (rejection === null) eligible.push(candidate);
    else rejected.push({ candidate, rejection });
  }
  return { eligible, rejected };
}
