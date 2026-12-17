// Part of #557
// osmos-api 934b51b9 tools/api/request.c:79-84 switches to its plain (no
// reasoning) chat mode on a top-level `thinking` whose `type` is "disabled",
// the Anthropic shape it reads natively. translateAnthropicRequest has no
// chat field for `thinking` and drops it, so a Messages client's explicit
// disable never reached osmos-api.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function carryLibosmosAnthropicThinkingDisabled(
  body: Record<string, unknown>,
  anthropicRequest: unknown,
): string[] {
  if (!isRecord(anthropicRequest)) return [];
  const thinking = anthropicRequest["thinking"];
  if (!isRecord(thinking) || thinking["type"] !== "disabled") return [];
  if (Object.hasOwn(body, "thinking")) return [];
  // Only the switch itself, never a copy of the client object: budget_tokens
  // and any other key have no chat equivalent.
  body["thinking"] = { type: "disabled" };
  return ["thinking"];
}
