import { expect, test } from "bun:test";

import type { CountedChatKind } from "../../src/residency/counted-chat-shape.js";

import { boundOwnerRequest } from "../../src/residency/owner-request-bounds.js";

const MODEL = "fixture.gguf";
const LIMITS = { maxQueuedBytes: 4096, maxCompletionTokens: 8, maxContextTokens: 64 };

function textChat(): Record<string, unknown> {
  return {
    model: MODEL,
    messages: [{ role: "user", content: "hello" }],
    max_completion_tokens: 3,
    reasoning_effort: "low",
    chat_template_kwargs: { reasoning_effort: "low", enable_thinking: true },
  };
}

function toolChat(): Record<string, unknown> {
  return {
    ...textChat(),
    stream: true,
    stream_options: { include_usage: true },
    tools: [
      {
        type: "function",
        function: { name: "lookup", parameters: { type: "object" } },
      },
    ],
  };
}

function bound(
  body: Record<string, unknown>,
  kind: CountedChatKind,
): ReturnType<typeof boundOwnerRequest> {
  return boundOwnerRequest(
    {
      target: "http://engine.invalid/v1/chat/completions",
      deadlineMs: Date.now() + 1_000,
      body: JSON.stringify(body),
      clientSignal: new AbortController().signal,
      principal: { bearer: null },
    },
    LIMITS,
    MODEL,
    kind,
  );
}

function admittedBody(body: Record<string, unknown>, kind: CountedChatKind): unknown {
  const result = bound(body, kind);
  if ("code" in result) throw new Error(`unexpected admission refusal: ${result.code}`);
  if (result.body === undefined) throw new Error("expected a bounded request body");
  return JSON.parse(result.body) as unknown;
}

test("counted owner admission preserves accepted reasoning controls", () => {
  for (const [kind, body] of [
    ["text", textChat()],
    ["function-tools", toolChat()],
  ] as const) {
    const expected: Record<string, unknown> = { ...body, max_tokens: 3 };
    delete expected["max_completion_tokens"];
    expect(admittedBody(body, kind)).toEqual(expected);
  }
});

test("counted owner admission refuses invalid reasoning controls", () => {
  const invalidControls: Record<string, unknown>[] = [
    { reasoning_effort: "ultra" },
    { chat_template_kwargs: "low" },
    { chat_template_kwargs: { reasoning_effort: "ultra" } },
    { chat_template_kwargs: { enable_thinking: "false" } },
    { chat_template_kwargs: { foo: 1 } },
  ];
  for (const controls of invalidControls) {
    expect(bound({ ...textChat(), ...controls }, "text")).toEqual({ code: "InvalidRequest" });
    expect(bound({ ...toolChat(), ...controls }, "function-tools")).toEqual({
      code: "InvalidRequest",
    });
  }
});
