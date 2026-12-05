import { z } from "zod";

export type CountedChatKind = "text" | "function-tools";

const MAX_TOOLS = 32;
const MAX_CALLS = 16;
const MAX_SCHEMA_DEPTH = 8;
const MAX_SCHEMA_NODES = 256;
const MAX_ARGUMENT_DEPTH = 16;
const MAX_ARGUMENT_NODES = 256;
const MAX_REASONING_CHARS = 65_536;

const TEXT_FIELDS = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "n",
  "reasoning_effort",
  "chat_template_kwargs",
]);
const TOOL_FIELDS = new Set([...TEXT_FIELDS, "tools", "tool_choice", "temperature"]);
const reasoningEffort = z.enum(["none", "off", "minimal", "low", "medium", "high", "xhigh"]);

export const reasoningChatControlsSchema = z.strictObject({
  reasoning_effort: reasoningEffort.optional(),
  chat_template_kwargs: z
    .strictObject({
      reasoning_effort: reasoningEffort.optional(),
      enable_thinking: z.boolean().optional(),
    })
    .optional(),
});

const functionName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const callId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u);
const textMessage = z.strictObject({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string(),
});
const textMessages = z.array(textMessage).min(1);
const toolCall = z.strictObject({
  type: z.literal("function"),
  id: callId,
  function: z.strictObject({ name: functionName, arguments: z.string() }),
});
const messagesWithTools = z
  .array(
    z.union([
      textMessage,
      z
        .strictObject({
          role: z.literal("assistant"),
          content: z.string().nullable().optional(),
          reasoning_content: z.string().max(MAX_REASONING_CHARS).optional(),
          tool_calls: z.array(toolCall).min(1).max(MAX_CALLS).optional(),
        })
        .refine(
          (message) =>
            message.tool_calls !== undefined ||
            (message.reasoning_content !== undefined && typeof message.content === "string"),
        ),

      z.strictObject({ role: z.literal("tool"), tool_call_id: callId, content: z.string() }),
    ]),
  )
  .min(1);
const toolDefinition = z.strictObject({
  type: z.literal("function"),
  function: z.strictObject({
    name: functionName,
    description: z.string().optional(),
    parameters: z.unknown(),
    strict: z.boolean().optional(),
  }),
});
const toolDefinitions = z.array(toolDefinition).min(1).max(MAX_TOOLS);
const namedChoice = z.strictObject({
  type: z.literal("function"),
  function: z.strictObject({ name: functionName }),
});
const streamOptions = z.strictObject({ include_usage: z.boolean() });
const chatTemperature = z.number().min(0).max(2).optional();

type JsonScalar = string | number | boolean | null;
const parameterSchema = z.strictObject({
  type: z.enum(["object", "array", "string", "number", "integer", "boolean", "null"]),
  description: z.string().optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  required: z.array(z.string()).optional(),
  additionalProperties: z.literal(false).optional(),
  items: z.unknown().optional(),
  enum: z
    .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .min(1)
    .optional(),
  const: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
});
type Parameter = z.infer<typeof parameterSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scalarMatches(kind: Parameter["type"], value: JsonScalar): boolean {
  switch (kind) {
    case "null":
      return value === null;
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "object":
    case "array":
      return false;
    case "string":
    case "number":
    case "boolean":
      return typeof value === kind;
  }
}

function validParameterFields(schema: Parameter): boolean {
  const { type, properties, required, additionalProperties, items } = schema;
  if (type === "object")
    return (
      items === undefined &&
      (required === undefined ||
        (new Set(required).size === required.length &&
          required.every((key) => properties !== undefined && Object.hasOwn(properties, key))))
    );
  return (
    properties === undefined &&
    required === undefined &&
    additionalProperties === undefined &&
    (type === "array" ? items !== undefined : items === undefined)
  );
}

function boundedParameter(value: unknown, depth: number, budget: { remaining: number }): boolean {
  if (depth > MAX_SCHEMA_DEPTH || budget.remaining-- <= 0) return false;
  const parsed = parameterSchema.safeParse(value);
  if (!parsed.success || !validParameterFields(parsed.data)) return false;
  const schema = parsed.data;
  if (
    schema.enum?.some((entry) => !scalarMatches(schema.type, entry)) === true ||
    (schema.const !== undefined && !scalarMatches(schema.type, schema.const))
  )
    return false;
  if (schema.type === "array") return boundedParameter(schema.items, depth + 1, budget);
  const children = Object.values(schema.properties ?? {});
  return (
    children.length <= budget.remaining &&
    children.every((child) => boundedParameter(child, depth + 1, budget))
  );
}

function availableTools(value: unknown): Set<string> | undefined {
  const parsed = toolDefinitions.safeParse(value);
  if (!parsed.success) return undefined;
  const budget = { remaining: MAX_SCHEMA_NODES };
  const names = new Set<string>();
  for (const { function: tool } of parsed.data) {
    const parameters = tool.parameters;
    if (
      names.has(tool.name) ||
      !isRecord(parameters) ||
      parameters["type"] !== "object" ||
      !boundedParameter(parameters, 0, budget)
    )
      return undefined;
    names.add(tool.name);
  }
  return names;
}

function validToolChoice(value: unknown, tools: ReadonlySet<string>): boolean {
  if (value === undefined || value === "auto" || value === "none" || value === "required")
    return true;
  const parsed = namedChoice.safeParse(value);
  return parsed.success && tools.has(parsed.data.function.name);
}

function boundedJson(value: unknown, depth: number, budget: { remaining: number }): boolean {
  if (depth > MAX_ARGUMENT_DEPTH || budget.remaining-- <= 0) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((child) => boundedJson(child, depth + 1, budget));
  return (
    !isRecord(value) || Object.values(value).every((child) => boundedJson(child, depth + 1, budget))
  );
}

function validArguments(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) && boundedJson(value, 0, { remaining: MAX_ARGUMENT_NODES });
  } catch {
    return false;
  }
}

type ToolHistory = { pending: Set<string>; seen: Set<string> };

function addToolCalls(
  calls: readonly z.infer<typeof toolCall>[],
  tools: ReadonlySet<string>,
  history: ToolHistory,
): boolean {
  for (const call of calls) {
    if (
      history.seen.has(call.id) ||
      !tools.has(call.function.name) ||
      !validArguments(call.function.arguments)
    )
      return false;
    history.pending.add(call.id);
    history.seen.add(call.id);
  }
  return true;
}

function advanceToolHistory(
  message: z.infer<typeof messagesWithTools>[number],
  tools: ReadonlySet<string>,
  history: ToolHistory,
): boolean {
  if (message.role === "tool") return history.pending.delete(message.tool_call_id);
  if (history.pending.size > 0) return false;
  const calls = "tool_calls" in message ? message.tool_calls : undefined;
  return calls === undefined || addToolCalls(calls, tools, history);
}

function validToolHistory(value: unknown, tools: ReadonlySet<string>): boolean {
  const parsed = messagesWithTools.safeParse(value);
  if (!parsed.success) return false;
  const history: ToolHistory = { pending: new Set(), seen: new Set() };
  return (
    parsed.data.every((message) => advanceToolHistory(message, tools, history)) &&
    history.pending.size === 0
  );
}

function validStreaming(body: Record<string, unknown>): boolean {
  const stream = body["stream"];
  const options = body["stream_options"];
  return (
    (stream === undefined || typeof stream === "boolean") &&
    (options === undefined || (stream === true && streamOptions.safeParse(options).success))
  );
}

function validReasoningControls(body: Record<string, unknown>): boolean {
  return reasoningChatControlsSchema.safeParse({
    reasoning_effort: body["reasoning_effort"],
    chat_template_kwargs: body["chat_template_kwargs"],
  }).success;
}

export function countedChatKind(body: Record<string, unknown>): CountedChatKind | undefined {
  if (!validStreaming(body) || !validReasoningControls(body)) return undefined;
  const fields = Object.keys(body);
  if (fields.every((field) => TEXT_FIELDS.has(field))) {
    return textMessages.safeParse(body["messages"]).success ? "text" : undefined;
  }
  if (
    !fields.every((field) => TOOL_FIELDS.has(field)) ||
    !chatTemperature.safeParse(body["temperature"]).success
  )
    return undefined;
  const tools = availableTools(body["tools"]);
  return tools !== undefined &&
    validToolChoice(body["tool_choice"], tools) &&
    validToolHistory(body["messages"], tools)
    ? "function-tools"
    : undefined;
}
