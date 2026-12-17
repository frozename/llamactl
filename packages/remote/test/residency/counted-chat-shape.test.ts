// Part of #335
import { describe, expect, test } from "bun:test";

import { countedChatKind, type CountedChatKind } from "../../src/residency/counted-chat-shape.js";

const MODEL = "qwen-7b-chat";
const PROMPT = "hi";
const REASONING_EFFORTS = ["none", "off", "minimal", "low", "medium", "high", "xhigh"] as const;

function kind(body: Record<string, unknown>): CountedChatKind | undefined {
  return countedChatKind(body);
}

function textMessage(role: string, content: unknown): Record<string, unknown> {
  return { role, content };
}

function textRequest(
  messages: unknown[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { model: MODEL, messages, ...extra };
}

function toolDefinition(
  name: string,
  parameters: unknown = { type: "object" },
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { type: "function", function: { name, parameters, ...extra } };
}

function toolRequest(
  messages: unknown[],
  tools: unknown[] = [toolDefinition("lookup")],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { model: MODEL, messages, tools, ...extra };
}

function callShape(id: string, name = "lookup", args = "{}"): Record<string, unknown> {
  return { type: "function", id, function: { name, arguments: args } };
}

function assistantToolCalls(calls: unknown[]): Record<string, unknown> {
  return { role: "assistant", tool_calls: calls };
}

function callMessage(
  calls: { id: string; name: string; args?: string }[],
): Record<string, unknown> {
  return assistantToolCalls(calls.map((call) => callShape(call.id, call.name, call.args)));
}

function resultFor(id: string, content = "done"): Record<string, unknown> {
  return { role: "tool", tool_call_id: id, content };
}

function labelSequence(count: number, prefix: string): string[] {
  const labels: string[] = [];
  for (let index = 0; index < count; index += 1) labels.push(`${prefix}${String(index)}`);
  return labels;
}

function answeredRound(count: number): unknown[] {
  const calls = labelSequence(count, "c").map((id) => ({ id, name: "lookup" }));
  return [callMessage(calls), ...calls.map((call) => resultFor(call.id))];
}

function toolList(names: string[]): unknown[] {
  return names.map((name) => toolDefinition(name));
}

// The parameters root is one schema node and `tailSchema` is always the last
// child, so `childCount` is the exact node total minus one.
function wideObjectSchema(childCount: number, tailSchema: unknown = { type: "string" }): unknown {
  const properties: Record<string, unknown> = {};
  for (const label of labelSequence(childCount - 1, "p")) properties[label] = { type: "string" };
  properties["tail"] = tailSchema;
  return { type: "object", properties };
}

function depthObjectSchema(levels: number): unknown {
  let schema: Record<string, unknown> = { type: "string" };
  for (let level = 0; level < levels; level += 1) {
    schema = { type: "object", properties: { nested: schema } };
  }
  return schema;
}

function propertyTool(schema: unknown, key = "q"): unknown[] {
  return [toolDefinition("lookup", { type: "object", properties: { [key]: schema } })];
}

function objectArguments(propertyCount: number): string {
  const args: Record<string, unknown> = {};
  for (const label of labelSequence(propertyCount, "p")) args[label] = "v";
  return JSON.stringify(args);
}

function nestedArrayValue(depth: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < depth; level += 1) value = [value];
  return value;
}

// The arguments object root sits at depth 0, so `nestedArrayValue(depth - 1)`
// puts the innermost scalar at exactly `depth`.
function argumentsWithDepth(depth: number): string {
  return JSON.stringify({ a: nestedArrayValue(depth - 1) });
}

function callWithArguments(args: string, id = "c0"): unknown[] {
  return [callMessage([{ id, name: "lookup", args }]), resultFor(id)];
}

describe("counted chat text shape", () => {
  test("(t1) a non-empty messages array of text messages is counted as text", () => {
    expect(kind(textRequest([textMessage("user", PROMPT)]))).toBe("text");
    expect(kind(textRequest([]))).toBeUndefined();
    expect(kind(textRequest([textMessage("user", PROMPT), textMessage("assistant", "yo")]))).toBe(
      "text",
    );
    expect(kind({ model: MODEL, messages: PROMPT })).toBeUndefined();
  });

  test("(t2) only system, user and assistant roles count as text", () => {
    const roles = [
      textMessage("system", "rules"),
      textMessage("user", PROMPT),
      textMessage("assistant", "yo"),
    ];
    expect(kind(textRequest(roles))).toBe("text");
    expect(kind(textRequest([textMessage("developer", PROMPT)]))).toBeUndefined();
    expect(kind(textRequest([textMessage("tool", "done")]))).toBeUndefined();
  });

  test("(t3) text message content must be a string", () => {
    expect(kind(textRequest([textMessage("user", PROMPT)]))).toBe("text");
    expect(kind(textRequest([textMessage("user", 7)]))).toBeUndefined();
    expect(kind(textRequest([textMessage("user", null)]))).toBeUndefined();
  });

  test("(t4) text messages refuse unknown fields", () => {
    expect(kind(textRequest([{ role: "user", content: PROMPT }]))).toBe("text");
    expect(kind(textRequest([{ role: "user", content: PROMPT, name: "ada" }]))).toBeUndefined();
  });

  test("(t5) text bodies allow only the sampled generation fields", () => {
    expect(kind(textRequest([textMessage("user", PROMPT)], { max_tokens: 32 }))).toBe("text");
    expect(
      kind(textRequest([textMessage("user", PROMPT)], { max_completion_tokens: 32, n: 1 })),
    ).toBe("text");
    expect(kind(textRequest([textMessage("user", PROMPT)], { top_p: 0.5 }))).toBeUndefined();
    expect(
      kind(
        textRequest([textMessage("user", PROMPT)], { response_format: { type: "json_object" } }),
      ),
    ).toBeUndefined();
  });

  test("(t6) tool-call fields are refused when no tools were declared", () => {
    expect(kind(textRequest([{ role: "assistant", content: "thinking" }]))).toBe("text");
    expect(kind(textRequest([callMessage([{ id: "c0", name: "lookup" }])]))).toBeUndefined();
    expect(kind(textRequest([resultFor("c0")]))).toBeUndefined();
  });

  test("(t7) stream must be a boolean", () => {
    expect(kind(textRequest([textMessage("user", PROMPT)], { stream: true }))).toBe("text");
    expect(kind(textRequest([textMessage("user", PROMPT)], { stream: "true" }))).toBeUndefined();
    expect(kind(textRequest([textMessage("user", PROMPT)], { stream: 1 }))).toBeUndefined();
  });

  test("(t8) stream_options need stream true and include_usage alone", () => {
    const messages = [textMessage("user", PROMPT)];
    const body = (stream: unknown, options: unknown): Record<string, unknown> =>
      textRequest(messages, { stream, stream_options: options });
    expect(kind(body(true, { include_usage: true }))).toBe("text");
    expect(kind(body(false, { include_usage: true }))).toBeUndefined();
    expect(kind(body(undefined, { include_usage: true }))).toBeUndefined();
    expect(kind(body(true, {}))).toBeUndefined();
    expect(kind(body(true, { include_usage: "yes" }))).toBeUndefined();
    expect(kind(body(true, { include_usage: true, usage: {} }))).toBeUndefined();
  });
});

describe("counted chat reasoning controls", () => {
  const messages = [textMessage("user", PROMPT)];
  const bounded = (effort: (typeof REASONING_EFFORTS)[number]): Record<string, unknown> => ({
    reasoning_effort: effort,
    chat_template_kwargs: { reasoning_effort: effort, enable_thinking: effort !== "off" },
  });

  test("(r1) bounded reasoning fields count in text bodies", () => {
    for (const effort of REASONING_EFFORTS) {
      expect(kind(textRequest(messages, bounded(effort)))).toBe("text");
    }
    expect(kind(textRequest(messages, { reasoning_effort: "low" }))).toBe("text");
    expect(kind(textRequest(messages, { chat_template_kwargs: {} }))).toBe("text");
    expect(kind(textRequest(messages, { chat_template_kwargs: { enable_thinking: false } }))).toBe(
      "text",
    );
    expect(
      kind(textRequest(messages, { chat_template_kwargs: { reasoning_effort: "minimal" } })),
    ).toBe("text");
  });

  test("(r2) bounded reasoning fields count in streamed tool bodies", () => {
    for (const effort of REASONING_EFFORTS) {
      expect(
        kind(
          toolRequest(messages, [toolDefinition("lookup")], {
            stream: true,
            stream_options: { include_usage: true },
            ...bounded(effort),
          }),
        ),
      ).toBe("function-tools");
    }
  });

  test("(r3) invalid reasoning values are refused in either shape", () => {
    const invalidControls: Record<string, unknown>[] = [
      { reasoning_effort: "ultra" },
      { reasoning_effort: null },
      { chat_template_kwargs: "low" },
      { chat_template_kwargs: { reasoning_effort: "ultra" } },
      { chat_template_kwargs: { reasoning_effort: null } },
      { chat_template_kwargs: { enable_thinking: "false" } },
      { chat_template_kwargs: { enable_thinking: null } },
      { chat_template_kwargs: { foo: 1 } },
    ];
    for (const controls of invalidControls) {
      expect(kind(textRequest(messages, controls))).toBeUndefined();
      expect(kind(toolRequest(messages, [toolDefinition("lookup")], controls))).toBeUndefined();
    }
  });
});

describe("counted chat tool definitions", () => {
  const messages = [textMessage("user", PROMPT)];

  test("(d1) a valid tools array switches the kind from text to function-tools", () => {
    expect(kind(textRequest(messages))).toBe("text");
    expect(kind(toolRequest(messages))).toBe("function-tools");
  });

  test("(d2) tools must be a non-empty array", () => {
    expect(kind(toolRequest(messages, [toolDefinition("lookup")]))).toBe("function-tools");
    expect(kind(toolRequest(messages, []))).toBeUndefined();
    expect(kind({ model: MODEL, messages, tools: "lookup" })).toBeUndefined();
    expect(kind(toolRequest([], [toolDefinition("lookup")]))).toBeUndefined();
  });

  test("(d3) at most 32 tools are counted", () => {
    expect(kind(toolRequest(messages, toolList(labelSequence(32, "t"))))).toBe("function-tools");
    expect(kind(toolRequest(messages, toolList(labelSequence(33, "t"))))).toBeUndefined();
  });

  test("(d4) duplicate tool names are refused", () => {
    expect(kind(toolRequest(messages, toolList(["lookup", "fetch"])))).toBe("function-tools");
    expect(kind(toolRequest(messages, toolList(["lookup", "lookup"])))).toBeUndefined();
  });

  test("(d5) every tool must be of type function with a function object", () => {
    expect(kind(toolRequest(messages, [toolDefinition("lookup")]))).toBe("function-tools");
    expect(
      kind(
        toolRequest(messages, [
          { type: "custom", function: { name: "lookup", parameters: { type: "object" } } },
        ]),
      ),
    ).toBeUndefined();
    expect(
      kind(
        toolRequest(messages, [
          { type: "Function", function: { name: "lookup", parameters: { type: "object" } } },
        ]),
      ),
    ).toBeUndefined();
    expect(
      kind(
        toolRequest(messages, [{ function: { name: "lookup", parameters: { type: "object" } } }]),
      ),
    ).toBeUndefined();
    expect(
      kind(toolRequest(messages, [{ type: "function", function: { name: "lookup" } }])),
    ).toBeUndefined();
  });

  test("(d6) tool definitions refuse unknown fields", () => {
    expect(kind(toolRequest(messages, [toolDefinition("lookup")]))).toBe("function-tools");
    expect(
      kind(
        toolRequest(messages, [
          {
            type: "function",
            function: { name: "lookup", parameters: { type: "object" } },
            cache_control: true,
          },
        ]),
      ),
    ).toBeUndefined();
    expect(
      kind(
        toolRequest(messages, [toolDefinition("lookup", { type: "object" }, { parameters2: {} })]),
      ),
    ).toBeUndefined();
    expect(kind(toolRequest(messages, [{ type: "function", name: "lookup" }]))).toBeUndefined();
  });

  test("(d7) tool names match ^[A-Za-z0-9_-]{1,64}$", () => {
    expect(kind(toolRequest(messages, [toolDefinition("a".repeat(64))]))).toBe("function-tools");
    expect(kind(toolRequest(messages, [toolDefinition("a".repeat(65))]))).toBeUndefined();
    expect(kind(toolRequest(messages, [toolDefinition("lookup.v1")]))).toBeUndefined();
    expect(kind(toolRequest(messages, [toolDefinition("")]))).toBeUndefined();
  });

  test("(d8) description and strict are optional and typed", () => {
    expect(
      kind(
        toolRequest(messages, [
          toolDefinition(
            "lookup",
            { type: "object" },
            { description: "finds things", strict: true },
          ),
        ]),
      ),
    ).toBe("function-tools");
    expect(
      kind(
        toolRequest(messages, [toolDefinition("lookup", { type: "object" }, { description: 7 })]),
      ),
    ).toBeUndefined();
    expect(
      kind(
        toolRequest(messages, [toolDefinition("lookup", { type: "object" }, { strict: "true" })]),
      ),
    ).toBeUndefined();
  });

  test("(d9) temperature 0..2 needs a tools body", () => {
    expect(kind(toolRequest(messages, [toolDefinition("lookup")], { temperature: 0 }))).toBe(
      "function-tools",
    );
    expect(kind(toolRequest(messages, [toolDefinition("lookup")], { temperature: 2 }))).toBe(
      "function-tools",
    );
    expect(
      kind(toolRequest(messages, [toolDefinition("lookup")], { temperature: 2.5 })),
    ).toBeUndefined();
    expect(
      kind(toolRequest(messages, [toolDefinition("lookup")], { temperature: -0.5 })),
    ).toBeUndefined();
    expect(kind(textRequest(messages, { temperature: 1 }))).toBeUndefined();
  });
});

describe("counted chat parameter schema bounds", () => {
  const messages = [textMessage("user", PROMPT)];

  const withParameters = (parameters: unknown): CountedChatKind | undefined =>
    kind(toolRequest(messages, [toolDefinition("lookup", parameters)]));

  const withProperty = (schema: unknown): CountedChatKind | undefined =>
    kind(toolRequest(messages, propertyTool(schema)));

  test("(s1) parameters must be an object-typed schema", () => {
    expect(withParameters({ type: "object" })).toBe("function-tools");
    expect(withParameters({ type: "string" })).toBeUndefined();
    expect(withParameters("all")).toBeUndefined();
    expect(withParameters(["q"])).toBeUndefined();
  });

  test("(s2) required keys must be unique and declared in properties", () => {
    const properties = { q: { type: "string" } };
    expect(withParameters({ type: "object", properties, required: ["q"] })).toBe("function-tools");
    expect(withParameters({ type: "object", properties: {}, required: [] })).toBe("function-tools");
    expect(withParameters({ type: "object", properties, required: ["missing"] })).toBeUndefined();
    expect(withParameters({ type: "object", properties, required: ["q", "q"] })).toBeUndefined();
    expect(withParameters({ type: "object", required: ["q"] })).toBeUndefined();
  });

  test("(s3) items belong to arrays only", () => {
    expect(withProperty({ type: "array", items: { type: "string" } })).toBe("function-tools");
    expect(withProperty({ type: "array" })).toBeUndefined();
    expect(withProperty({ type: "array", items: "string" })).toBeUndefined();
    expect(withProperty({ type: "string", items: { type: "string" } })).toBeUndefined();
    expect(withProperty({ type: "object", items: { type: "string" } })).toBeUndefined();
  });

  test("(s4) additionalProperties is objects-only and must be false", () => {
    expect(withParameters({ type: "object", additionalProperties: false })).toBe("function-tools");
    expect(withParameters({ type: "object", additionalProperties: true })).toBeUndefined();
    expect(withProperty({ type: "string", additionalProperties: false })).toBeUndefined();
  });

  test("(s5) enum entries must be non-empty and match the declared type", () => {
    expect(withProperty({ type: "string", enum: ["km", "mi"] })).toBe("function-tools");
    expect(withProperty({ type: "integer", enum: [3] })).toBe("function-tools");
    expect(withProperty({ type: "boolean", enum: [true] })).toBe("function-tools");
    expect(withProperty({ type: "null", enum: [null] })).toBe("function-tools");
    expect(withProperty({ type: "string", enum: ["km", 2] })).toBeUndefined();
    expect(withProperty({ type: "string", enum: [] })).toBeUndefined();
    expect(withProperty({ type: "integer", enum: [1.5] })).toBeUndefined();
    expect(withProperty({ type: "number", enum: [true] })).toBeUndefined();
  });

  test("(s6) const must match the declared type", () => {
    expect(withProperty({ type: "string", const: "fixed" })).toBe("function-tools");
    expect(withProperty({ type: "boolean", const: false })).toBe("function-tools");
    expect(withProperty({ type: "number", const: "fixed" })).toBeUndefined();
    expect(withProperty({ type: "integer", const: 1.5 })).toBeUndefined();
  });

  test("(s7) only the sampled JSON Schema keywords are accepted", () => {
    expect(withProperty({ type: "integer", description: "count" })).toBe("function-tools");
    expect(withProperty({ type: "string", minLength: 2 })).toBeUndefined();
    expect(withProperty({ type: "anyOf" })).toBeUndefined();
    expect(withProperty({})).toBeUndefined();
  });

  test("(s8) nested schemas are capped at 9 levels", () => {
    expect(withParameters(depthObjectSchema(8))).toBe("function-tools");
    expect(withParameters(depthObjectSchema(9))).toBeUndefined();
  });

  test("(s9) one tool schema is capped at 256 nodes", () => {
    expect(withParameters(wideObjectSchema(255))).toBe("function-tools");
    expect(withParameters(wideObjectSchema(256))).toBeUndefined();
    expect(withParameters(wideObjectSchema(255, { type: "nope" }))).toBeUndefined();
  });

  test("(s10) the 256 node budget is shared by every tool", () => {
    const oneWideTool = [toolDefinition("lookup", wideObjectSchema(150))];
    const twoWideTools = [
      toolDefinition("lookup", wideObjectSchema(150)),
      toolDefinition("fetch", wideObjectSchema(150)),
    ];
    expect(kind(toolRequest(messages, oneWideTool))).toBe("function-tools");
    expect(kind(toolRequest(messages, twoWideTools))).toBeUndefined();
  });
});

describe("counted chat tool_choice", () => {
  const messages = [textMessage("user", PROMPT)];

  const withChoice = (choice: unknown): CountedChatKind | undefined =>
    kind(
      toolRequest(messages, [toolDefinition("lookup"), toolDefinition("fetch")], {
        tool_choice: choice,
      }),
    );

  test("(c1) tool_choice may be absent but never null", () => {
    expect(kind(toolRequest(messages, [toolDefinition("lookup")]))).toBe("function-tools");
    expect(withChoice(null)).toBeUndefined();
    expect(withChoice(0)).toBeUndefined();
  });

  test("(c2) auto, none and required are the only bare string choices", () => {
    for (const choice of ["auto", "none", "required"]) {
      expect(withChoice(choice)).toBe("function-tools");
    }
    expect(withChoice("sometimes")).toBeUndefined();
    expect(withChoice("AUTO")).toBeUndefined();
  });

  test("(c3) a named choice must be a declared function", () => {
    expect(withChoice({ type: "function", function: { name: "lookup" } })).toBe("function-tools");
    expect(withChoice({ type: "function", function: { name: "search" } })).toBeUndefined();
    expect(withChoice({ type: "custom", function: { name: "lookup" } })).toBeUndefined();
    expect(
      withChoice({ type: "function", function: { name: "lookup", arguments: "{}" } }),
    ).toBeUndefined();
    expect(withChoice({ type: "function" })).toBeUndefined();
    expect(
      withChoice({ type: "function", function: { name: "lookup" }, fallback: "none" }),
    ).toBeUndefined();
  });

  test("(c4) a named choice is still bound by the tools and streaming rules", () => {
    expect(withChoice({ type: "function", function: { name: "fetch" } })).toBe("function-tools");
    expect(
      kind(
        toolRequest(messages, [toolDefinition("lookup")], {
          stream: true,
          tool_choice: { type: "function", function: { name: "lookup" } },
        }),
      ),
    ).toBe("function-tools");
    expect(
      kind(
        toolRequest(messages, [toolDefinition("lookup")], {
          stream_options: { include_usage: true },
          tool_choice: { type: "function", function: { name: "lookup" } },
        }),
      ),
    ).toBeUndefined();
  });
});

describe("counted chat tool-call history", () => {
  const round = [callMessage([{ id: "c0", name: "lookup" }]), resultFor("c0")];

  test("(h1) every tool call needs its tool result before the message list ends", () => {
    expect(kind(toolRequest([textMessage("user", PROMPT)], [toolDefinition("lookup")]))).toBe(
      "function-tools",
    );
    expect(kind(toolRequest(round))).toBe("function-tools");
    expect(kind(toolRequest([callMessage([{ id: "c0", name: "lookup" }])]))).toBeUndefined();
  });

  test("(h2) a tool result must answer an open call exactly once", () => {
    expect(kind(toolRequest(round))).toBe("function-tools");
    expect(kind(toolRequest([resultFor("c0"), ...round]))).toBeUndefined();
    expect(kind(toolRequest([...round, resultFor("c0")]))).toBeUndefined();
    expect(kind(toolRequest([resultFor("unknown")]))).toBeUndefined();
  });

  test("(h3) no other message may follow an unanswered tool call", () => {
    expect(kind(toolRequest([...round, textMessage("assistant", "the answer")]))).toBe(
      "function-tools",
    );
    const interrupted = [
      callMessage([{ id: "c0", name: "lookup" }]),
      textMessage("user", "still there?"),
      resultFor("c0"),
    ];
    expect(kind(toolRequest(interrupted))).toBeUndefined();
  });

  test("(h4) a round is closed by answering every call, in any order", () => {
    const calls = [
      callMessage([
        { id: "c0", name: "lookup" },
        { id: "c1", name: "lookup" },
      ]),
    ];
    expect(kind(toolRequest([...calls, resultFor("c1"), resultFor("c0")]))).toBe("function-tools");
    expect(kind(toolRequest([...calls, resultFor("c0")]))).toBeUndefined();
  });

  test("(h5) call ids must be unique across the history", () => {
    const twice = callMessage([
      { id: "c0", name: "lookup" },
      { id: "c0", name: "lookup" },
    ]);
    expect(
      kind(toolRequest([callMessage([{ id: "c0", name: "lookup" }]), resultFor("c0"), ...round])),
    ).toBeUndefined();
    expect(kind(toolRequest([twice, resultFor("c0"), resultFor("c0")]))).toBeUndefined();
  });

  test("(h6) tool calls may only name declared functions", () => {
    expect(
      kind(
        toolRequest(
          [callMessage([{ id: "c0", name: "lookup" }]), resultFor("c0")],
          [toolDefinition("lookup")],
        ),
      ),
    ).toBe("function-tools");
    expect(
      kind(
        toolRequest(
          [callMessage([{ id: "c0", name: "fetch" }]), resultFor("c0")],
          [toolDefinition("lookup")],
        ),
      ),
    ).toBeUndefined();
  });

  test("(h7) assistant messages need content, or reasoning plus content, or tool calls", () => {
    const silentCall = { role: "assistant", content: null, tool_calls: [callShape("c0")] };
    expect(kind(toolRequest([textMessage("assistant", "the answer")]))).toBe("function-tools");
    expect(
      kind(toolRequest([{ role: "assistant", content: "answer", reasoning_content: "because" }])),
    ).toBe("function-tools");
    expect(kind(toolRequest([silentCall, resultFor("c0")]))).toBe("function-tools");
    expect(kind(toolRequest([{ role: "assistant" }]))).toBeUndefined();
    expect(
      kind(toolRequest([{ role: "assistant", reasoning_content: "because" }])),
    ).toBeUndefined();
    expect(
      kind(toolRequest([{ role: "assistant", content: null, reasoning_content: "because" }])),
    ).toBeUndefined();
    expect(kind(toolRequest([{ role: "assistant", content: null }]))).toBeUndefined();
    expect(
      kind(
        toolRequest([
          { role: "assistant", content: 7, tool_calls: [callShape("c0")] },
          resultFor("c0"),
        ]),
      ),
    ).toBeUndefined();
  });

  // Replayed reasoning is not capped per message; the request body size limit
  // is the resource bound, so a heavy-thinking turn may exceed 64Ki characters.
  test("(h8) long reasoning_content counts, but must still be a string", () => {
    const longToolCall: Record<string, unknown> = {
      role: "assistant",
      content: null,
      reasoning_content: "r".repeat(200_000),
      tool_calls: [callShape("c0")],
    };
    expect(kind(toolRequest([longToolCall, resultFor("c0")]))).toBe("function-tools");
    expect(
      kind(toolRequest([{ role: "assistant", content: "answer", reasoning_content: 7 }])),
    ).toBeUndefined();
    expect(
      kind(toolRequest([{ role: "assistant", reasoning_content: "because" }])),
    ).toBeUndefined();
  });

  test("(h9) a tool-call message needs between 1 and 16 calls", () => {
    expect(kind(toolRequest(answeredRound(16)))).toBe("function-tools");
    expect(kind(toolRequest(answeredRound(17)))).toBeUndefined();
    expect(kind(toolRequest([assistantToolCalls([])]))).toBeUndefined();
  });

  test("(h10) call ids match ^[A-Za-z0-9_.:-]{1,128}$", () => {
    const long = "c".repeat(128);
    const ids = ["a.b:c-d_1", long];
    for (const id of ids) {
      expect(kind(toolRequest([callMessage([{ id, name: "lookup" }]), resultFor(id)]))).toBe(
        "function-tools",
      );
    }
    for (const id of ["a/b", "c".repeat(129), ""]) {
      expect(
        kind(toolRequest([callMessage([{ id, name: "lookup" }]), resultFor(id)])),
      ).toBeUndefined();
    }
  });

  test("(h11) tool calls must be function calls carrying an arguments string", () => {
    expect(kind(toolRequest([assistantToolCalls([callShape("c0")]), resultFor("c0")]))).toBe(
      "function-tools",
    );
    const refusedCalls = [
      { type: "custom", id: "c0", function: { name: "lookup", arguments: "{}" } },
      { type: "function", id: "c0", name: "lookup", arguments: "{}" },
      { type: "function", id: "c0", function: { name: "lookup" } },
      { type: "function", id: "c0", function: { name: "lookup", arguments: 7 } },
      // An array stringifies to its element, so this is refused for its type, not its shape.
      { type: "function", id: "c0", function: { name: "lookup", arguments: ["{}"] } },
      { type: "function", id: "c0", function: { name: "lookup", arguments: "{}", extra: 1 } },
      { type: "function", id: "c0", extra: 1, function: { name: "lookup", arguments: "{}" } },
    ];
    for (const call of refusedCalls) {
      expect(kind(toolRequest([assistantToolCalls([call]), resultFor("c0")]))).toBeUndefined();
    }
  });

  test("(h12) tool results need an id and string content", () => {
    const asked = callMessage([{ id: "c0", name: "lookup" }]);
    expect(kind(toolRequest([asked, resultFor("c0", "3 km")]))).toBe("function-tools");
    expect(kind(toolRequest([asked, { role: "tool", tool_call_id: "c0" }]))).toBeUndefined();
    expect(kind(toolRequest([asked, { role: "tool", content: "3 km" }]))).toBeUndefined();
    expect(
      kind(
        toolRequest([
          textMessage("user", PROMPT),
          { role: "function", tool_call_id: "c0", content: "3 km" },
        ]),
      ),
    ).toBeUndefined();
    expect(
      kind(toolRequest([asked, { role: "tool", tool_call_id: "c0", content: 7 }])),
    ).toBeUndefined();
  });

  test("(h13) tool call arguments must parse to a JSON object", () => {
    expect(kind(toolRequest(callWithArguments('{"q":"berlin"}')))).toBe("function-tools");
    expect(kind(toolRequest(callWithArguments("{}")))).toBe("function-tools");
    for (const args of ["[]", '"query"', "null", "7", "{oops", ""]) {
      expect(kind(toolRequest(callWithArguments(args)))).toBeUndefined();
    }
  });

  test("(h14) tool call arguments refuse non-finite numbers", () => {
    expect(kind(toolRequest(callWithArguments('{"a": 1e308}')))).toBe("function-tools");
    expect(kind(toolRequest(callWithArguments('{"a": 1e400}')))).toBeUndefined();
    expect(kind(toolRequest(callWithArguments('{"a": [-1e400]}')))).toBeUndefined();
  });

  test("(h15) tool call arguments are capped at depth 16", () => {
    expect(kind(toolRequest(callWithArguments(argumentsWithDepth(16))))).toBe("function-tools");
    expect(kind(toolRequest(callWithArguments(argumentsWithDepth(17))))).toBeUndefined();
  });

  test("(h16) every tool call gets its own 256 node argument budget", () => {
    expect(kind(toolRequest(callWithArguments(objectArguments(255))))).toBe("function-tools");
    expect(kind(toolRequest(callWithArguments(objectArguments(256))))).toBeUndefined();
    const wide = objectArguments(200);
    const twoCalls = [
      callMessage([
        { id: "c0", name: "lookup", args: wide },
        { id: "c1", name: "lookup", args: wide },
      ]),
      resultFor("c0"),
      resultFor("c1"),
    ];
    expect(kind(toolRequest(twoCalls))).toBe("function-tools");
  });
});
