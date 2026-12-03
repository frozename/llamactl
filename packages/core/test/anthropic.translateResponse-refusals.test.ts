// packages/core/test/anthropic.translateResponse-refusals.test.ts
// Issue #335 — pins the refusal surface of translateOpenAIResponse: which malformed
// upstream OpenAI chat responses are rejected, the exact message each rejection
// carries (the two guard messages differ by one word, so only the full string tells
// them apart), and the zero-token usage default that keeps the Anthropic usage object
// total when the upstream omits it. Happy paths stay in
// anthropic.translateResponse.test.ts; nothing here re-tests them.
//
// Deliberately unpinned: tool_call `arguments` that decode to a JSON *array* are
// accepted today because the record guard behind tool_use input is a bare
// `typeof value === "object"`. That looks like a bug rather than a contract, so no
// case asserts either direction; scalar non-objects below are refused either way.

import { describe, expect, test } from "bun:test";

import type { OpenAIChatChoice, OpenAIChatResponse } from "../src/anthropic/types.js";

import { AnthropicTranslationError } from "../src/anthropic/translateRequest.js";
import { translateOpenAIResponse } from "../src/anthropic/translateResponse.js";

const MISSING_CHOICES = "openai response missing choices";
const MISSING_ASSISTANT_CHOICE = "openai response missing assistant choice";
const ARGUMENTS_NOT_AN_OBJECT =
  "invalid tool_call arguments for lookup_weather: tool call arguments must decode to an object";

function textChoice(): OpenAIChatChoice {
  return {
    index: 0,
    message: { role: "assistant", content: "hello" },
    finish_reason: "stop",
  };
}

function baseResponse(): OpenAIChatResponse {
  return {
    id: "msg_1",
    model: "claude-3-7-sonnet",
    choices: [textChoice()],
    usage: { prompt_tokens: 3, completion_tokens: 5 },
  };
}

function toolCallResponse(argumentsJson: string): OpenAIChatResponse {
  return {
    id: "msg_tool",
    model: "claude-3-7-sonnet",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "lookup_weather", arguments: argumentsJson },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 4, completion_tokens: 6 },
  };
}

function refusalMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (!(error instanceof AnthropicTranslationError)) {
      throw new Error("expected an AnthropicTranslationError refusal");
    }
    expect(error.statusCode).toBe(400);
    return error.message;
  }
  throw new Error("expected translateOpenAIResponse to refuse the response");
}

const missingRequiredFields: readonly { label: string; res: OpenAIChatResponse }[] = [
  { label: "id is an empty string", res: { ...baseResponse(), id: "" } },
  { label: "id is null", res: { ...baseResponse(), id: null } as unknown as OpenAIChatResponse },
  { label: "model is an empty string", res: { ...baseResponse(), model: "" } },
  {
    label: "model is null",
    res: { ...baseResponse(), model: null } as unknown as OpenAIChatResponse,
  },
];

const unusableChoices: readonly { label: string; res: OpenAIChatResponse }[] = [
  { label: "choices is an empty array", res: { ...baseResponse(), choices: [] } },
  {
    label: 'choices is the string "none"',
    res: { ...baseResponse(), choices: "none" } as unknown as OpenAIChatResponse,
  },
  {
    label: "choices is an object with length 2",
    res: { ...baseResponse(), choices: { length: 2 } } as unknown as OpenAIChatResponse,
  },
  {
    label: "choices is a number",
    res: { ...baseResponse(), choices: 3 } as unknown as OpenAIChatResponse,
  },
  {
    label: "choices is absent",
    res: { ...baseResponse(), choices: undefined } as unknown as OpenAIChatResponse,
  },
];

const unusableMessages: readonly { label: string; res: OpenAIChatResponse }[] = [
  {
    label: "the first choice omits message",
    res: {
      ...baseResponse(),
      choices: [{ index: 0, finish_reason: "stop" }],
    } as unknown as OpenAIChatResponse,
  },
  {
    label: "the first choice has a null message",
    res: {
      ...baseResponse(),
      choices: [{ index: 0, message: null, finish_reason: "stop" }],
    } as unknown as OpenAIChatResponse,
  },
  {
    label: "the first choice has a string message",
    res: {
      ...baseResponse(),
      choices: [{ index: 0, message: "hello", finish_reason: "stop" }],
    } as unknown as OpenAIChatResponse,
  },
  {
    label: "the first choice has a numeric message",
    res: {
      ...baseResponse(),
      choices: [{ index: 0, message: 7, finish_reason: "stop" }],
    } as unknown as OpenAIChatResponse,
  },
];

describe("translateOpenAIResponse refusals", () => {
  for (const { label, res } of missingRequiredFields) {
    test(`refuses a response whose ${label}`, () => {
      expect(refusalMessage(() => translateOpenAIResponse(res))).toBe(MISSING_CHOICES);
    });
  }

  for (const { label, res } of unusableChoices) {
    test(`refuses a response where ${label}`, () => {
      expect(refusalMessage(() => translateOpenAIResponse(res))).toBe(MISSING_CHOICES);
    });
  }

  for (const { label, res } of unusableMessages) {
    test(`${label} is refused as a missing assistant choice`, () => {
      expect(refusalMessage(() => translateOpenAIResponse(res))).toBe(MISSING_ASSISTANT_CHOICE);
    });
  }

  test("refuses tool_call arguments that are not JSON, naming the tool", () => {
    const prefix = "invalid tool_call arguments for lookup_weather: ";
    const message = refusalMessage(() => translateOpenAIResponse(toolCallResponse("{oops")));
    expect(message.startsWith(prefix)).toBe(true);
    expect(message.length).toBeGreaterThan(prefix.length);
  });

  test("refuses empty tool_call arguments, naming the tool", () => {
    const prefix = "invalid tool_call arguments for lookup_weather: ";
    const message = refusalMessage(() => translateOpenAIResponse(toolCallResponse("")));
    expect(message.startsWith(prefix)).toBe(true);
    expect(message.length).toBeGreaterThan(prefix.length);
  });

  for (const scalar of ["null", "123", '"text"', "true"]) {
    test(`refuses tool_call arguments that decode to the scalar ${scalar}`, () => {
      expect(refusalMessage(() => translateOpenAIResponse(toolCallResponse(scalar)))).toBe(
        ARGUMENTS_NOT_AN_OBJECT,
      );
    });
  }

  test("defaults usage to zero tokens when the upstream response omits usage", () => {
    expect(
      translateOpenAIResponse({
        id: "msg_no_usage",
        model: "claude-3-7-sonnet",
        choices: [textChoice()],
      }),
    ).toEqual({
      id: "msg_no_usage",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "hello" }],
      model: "claude-3-7-sonnet",
      stop_reason: "end_turn",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });
});
