// Part of #335: pins owner request bounds caps, prompt shapes and max_tokens
// normalisation. Body strings are literal so a key-order or field-drop change
// in the normaliser fails here instead of being re-derived from the input.
import type { LocalEngineRequest } from "@llamactl/core/residency/engine-forwarder";

import { describe, expect, test } from "bun:test";

import type { CountedChatKind } from "../../src/residency/counted-chat-shape.js";

import { boundOwnerRequest } from "../../src/residency/owner-request-bounds.js";

const BASE = "http://127.0.0.1:8080";

function makeRequest(
  target: string,
  body: string | null,
  pretokenizedCompletion?: true,
): LocalEngineRequest {
  return {
    target,
    deadlineMs: 1_000,
    body,
    clientSignal: new AbortController().signal,
    principal: { bearer: null },
    ...(pretokenizedCompletion !== undefined ? { pretokenizedCompletion } : {}),
  };
}

describe("owner request bounds queue byte cap", () => {
  test("rejects a null body before any cap is consulted", () => {
    const request = makeRequest(`${BASE}/v1/chat/completions`, null);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1 })).toEqual({
      code: "InvalidRequest",
    });
  });

  test("rejects a body one byte over the queue cap", () => {
    const request = makeRequest(`${BASE}/v1/completions`, '{"a":1}');
    expect(boundOwnerRequest(request, { maxQueuedBytes: 6 })).toEqual({
      code: "QueueBytesExceeded",
    });
  });

  test("admits a body exactly at the queue cap when no generation caps are set", () => {
    const request = makeRequest(`${BASE}/v1/completions`, '{"x":1}');
    expect(boundOwnerRequest(request, { maxQueuedBytes: 7 })).toEqual({
      bytes: 7,
      promptTokens: 0,
      completionTokens: 0,
    });
  });

  test("returns zeroed accounting without parsing the body when neither cap is set", () => {
    const request = makeRequest(`${BASE}/v1/chat/completions`, "{not json");
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024 })).toEqual({
      bytes: 9,
      promptTokens: 0,
      completionTokens: 0,
    });
  });

  test("treats an unknown path as zeroed with a completion cap and unverified with a context cap", () => {
    const zeroed = makeRequest(`${BASE}/v1/models`, "{}");
    expect(boundOwnerRequest(zeroed, { maxQueuedBytes: 1024, maxCompletionTokens: 4 })).toEqual({
      bytes: 2,
      promptTokens: 0,
      completionTokens: 0,
    });
    const unverified = makeRequest(`${BASE}/v1/models`, "{}");
    expect(boundOwnerRequest(unverified, { maxQueuedBytes: 1024, maxContextTokens: 64 })).toEqual({
      code: "ContextUnverified",
    });
  });
});

describe("owner request bounds prompt shapes", () => {
  test("counts a flat pretokenized completion prompt", () => {
    const body = '{"model":"m","prompt":[4,99],"max_tokens":3}';
    const request = makeRequest(`${BASE}/v1/completions`, body, true);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxContextTokens: 64 })).toEqual({
      bytes: 44,
      promptTokens: 2,
      completionTokens: 3,
      body,
    });
  });

  test("refuses the pretokenized count when an unlisted field is present", () => {
    const body = '{"model":"m","prompt":[4,99],"max_tokens":3,"temperature":0.2}';
    const request = makeRequest(`${BASE}/v1/completions`, body, true);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxContextTokens: 64 })).toEqual({
      code: "ContextUnverified",
    });
  });

  test("refuses the pretokenized count when a token id is out of range", () => {
    const body = '{"model":"m","prompt":[4,-1],"max_tokens":3}';
    const request = makeRequest(`${BASE}/v1/completions`, body, true);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxContextTokens: 64 })).toEqual({
      code: "ContextUnverified",
    });
  });

  test("refuses the pretokenized count without the verified-target flag", () => {
    const body = '{"model":"m","prompt":[4,99],"max_tokens":3}';
    const request = makeRequest(`${BASE}/v1/completions`, body);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxContextTokens: 64 })).toEqual({
      code: "ContextUnverified",
    });
  });

  test("admits a string prompt when only the completion cap is set", () => {
    const body = '{"model":"m","prompt":"hello","max_tokens":2}';
    const request = makeRequest(`${BASE}/v1/completions`, body);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxCompletionTokens: 8 })).toEqual({
      bytes: 45,
      promptTokens: 0,
      completionTokens: 2,
      body,
    });
  });

  test("rejects a numeric prompt without a context cap and marks it unverified with one", () => {
    const rejected = makeRequest(
      `${BASE}/v1/completions`,
      '{"model":"m","prompt":5,"max_tokens":2}',
    );
    expect(boundOwnerRequest(rejected, { maxQueuedBytes: 1024, maxCompletionTokens: 8 })).toEqual({
      code: "InvalidRequest",
    });
    const unverified = makeRequest(
      `${BASE}/v1/completions`,
      '{"model":"m","prompt":5,"max_tokens":2}',
    );
    expect(boundOwnerRequest(unverified, { maxQueuedBytes: 1024, maxContextTokens: 64 })).toEqual({
      code: "ContextUnverified",
    });
  });

  test("marks a chat request unverified when no counted chat kind was declared", () => {
    const body = '{"model":"m","messages":[{"role":"user","content":"hi"}],"max_tokens":2}';
    const request = makeRequest(`${BASE}/v1/chat/completions`, body);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxContextTokens: 64 })).toEqual({
      code: "ContextUnverified",
    });
  });
});

describe("owner request bounds max_tokens normalisation", () => {
  test("normalises max_completion_tokens to a single trailing max_tokens", () => {
    const request = makeRequest(
      `${BASE}/v1/completions`,
      '{"model":"m","prompt":[7,8],"max_completion_tokens":3}',
    );
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxCompletionTokens: 8 })).toEqual({
      bytes: 54,
      promptTokens: 0,
      completionTokens: 3,
      body: '{"model":"m","prompt":[7,8],"max_tokens":3}',
    });
  });

  test("normalises n_predict to max_tokens", () => {
    const request = makeRequest(
      `${BASE}/v1/completions`,
      '{"model":"m","prompt":[9],"n_predict":2}',
    );
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxCompletionTokens: 8 })).toEqual({
      bytes: 41,
      promptTokens: 0,
      completionTokens: 2,
      body: '{"model":"m","prompt":[9],"max_tokens":2}',
    });
  });

  test("counts the normalised body against the queue cap, not the original", () => {
    const request = makeRequest(
      `${BASE}/v1/completions`,
      '{"model":"m","prompt":[9],"n_predict":2}',
    );
    expect(boundOwnerRequest(request, { maxQueuedBytes: 40, maxCompletionTokens: 8 })).toEqual({
      code: "QueueBytesExceeded",
    });
  });

  test("keeps the n field while normalising the completion alias", () => {
    const request = makeRequest(
      `${BASE}/v1/completions`,
      '{"model":"m","prompt":[1],"n":1,"n_predict":2}',
    );
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxCompletionTokens: 8 })).toEqual({
      bytes: 47,
      promptTokens: 0,
      completionTokens: 2,
      body: '{"model":"m","prompt":[1],"n":1,"max_tokens":2}',
    });
  });

  test("rejects competing completion aliases", () => {
    const body = '{"model":"m","prompt":[1],"max_tokens":2,"max_completion_tokens":3}';
    const request = makeRequest(`${BASE}/v1/completions`, body);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxCompletionTokens: 8 })).toEqual({
      code: "InvalidRequest",
    });
  });

  test("rejects a non-unit sample count alongside a completion alias", () => {
    const body = '{"model":"m","prompt":[1],"n":2,"n_predict":2}';
    const request = makeRequest(`${BASE}/v1/completions`, body);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxCompletionTokens: 8 })).toEqual({
      code: "InvalidRequest",
    });
  });

  test("rejects non-positive and fractional completion caps", () => {
    for (const value of ["0", "2.5", '"8"']) {
      const body = `{"model":"m","prompt":[1],"max_tokens":${value}}`;
      const request = makeRequest(`${BASE}/v1/completions`, body);
      expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxCompletionTokens: 8 })).toEqual({
        code: "InvalidRequest",
      });
    }
  });

  test("rejects completion tokens over the completion cap", () => {
    const body = '{"model":"m","prompt":[4,99],"max_tokens":500}';
    const request = makeRequest(`${BASE}/v1/completions`, body, true);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 1024, maxCompletionTokens: 100 })).toEqual({
      code: "ContextLimitExceeded",
    });
  });

  test("admits completion tokens exactly at the completion cap and refuses one over", () => {
    const exactBody = '{"model":"m","prompt":"hello","max_tokens":8}';
    const exact = makeRequest(`${BASE}/v1/completions`, exactBody);
    expect(boundOwnerRequest(exact, { maxQueuedBytes: 1024, maxCompletionTokens: 8 })).toEqual({
      bytes: 45,
      promptTokens: 0,
      completionTokens: 8,
      body: exactBody,
    });
    const over = makeRequest(
      `${BASE}/v1/completions`,
      '{"model":"m","prompt":"hello","max_tokens":9}',
    );
    expect(boundOwnerRequest(over, { maxQueuedBytes: 1024, maxCompletionTokens: 8 })).toEqual({
      code: "ContextLimitExceeded",
    });
  });

  test("admits prompt plus completion exactly at the context cap and refuses one over", () => {
    const body = '{"model":"m","prompt":[3,1,4,1,5],"max_tokens":10}';
    const exact = makeRequest(`${BASE}/v1/completions`, body, true);
    expect(boundOwnerRequest(exact, { maxQueuedBytes: 1024, maxContextTokens: 15 })).toEqual({
      bytes: 50,
      promptTokens: 5,
      completionTokens: 10,
      body,
    });
    const over = makeRequest(`${BASE}/v1/completions`, body, true);
    expect(boundOwnerRequest(over, { maxQueuedBytes: 1024, maxContextTokens: 14 })).toEqual({
      code: "ContextLimitExceeded",
    });
  });

  test("rejects a model that does not match the expected model", () => {
    const body = '{"model":"m","prompt":[4,99],"max_tokens":3}';
    const request = makeRequest(`${BASE}/v1/completions`, body, true);
    expect(
      boundOwnerRequest(request, { maxQueuedBytes: 1024, maxContextTokens: 64 }, "other"),
    ).toEqual({ code: "InvalidRequest" });
  });

  test("admits a normalised body of exactly 71 bytes at a 71-byte cap", () => {
    const body = '{"model":"qwen2.5-coder:32b","prompt":[1,2,3,4,5,6,7,8],"max_tokens":5}';
    const request = makeRequest(`${BASE}/v1/completions`, body, true);
    expect(boundOwnerRequest(request, { maxQueuedBytes: 71, maxContextTokens: 64 })).toEqual({
      bytes: 71,
      promptTokens: 8,
      completionTokens: 5,
      body,
    });
  });
});

describe("owner request bounds counted chat", () => {
  test("normalises a declared text chat request with zero prompt tokens", () => {
    const request = makeRequest(
      `${BASE}/v1/chat/completions`,
      '{"model":"m","messages":[{"role":"user","content":"hi"}],"max_completion_tokens":4}',
    );
    expect(
      boundOwnerRequest(
        request,
        { maxQueuedBytes: 1024, maxCompletionTokens: 8 },
        undefined,
        "text",
      ),
    ).toEqual({
      bytes: 83,
      promptTokens: 0,
      completionTokens: 4,
      body: '{"model":"m","messages":[{"role":"user","content":"hi"}],"max_tokens":4}',
    });
  });

  test("rejects a body whose counted chat kind cannot be established", () => {
    const request = makeRequest(
      `${BASE}/v1/chat/completions`,
      '{"model":"m","messages":"not a message list","max_completion_tokens":4}',
    );
    expect(
      boundOwnerRequest(
        request,
        { maxQueuedBytes: 1024, maxCompletionTokens: 8 },
        undefined,
        "text",
      ),
    ).toEqual({ code: "InvalidRequest" });
  });

  test("rejects a counted chat kind on the completions path", () => {
    // A valid text-chat body, so only the path guard can refuse it.
    const request = makeRequest(
      `${BASE}/v1/completions`,
      '{"model":"m","messages":[{"role":"user","content":"hi"}],"max_tokens":2}',
    );
    expect(
      boundOwnerRequest(
        request,
        { maxQueuedBytes: 1024, maxCompletionTokens: 8 },
        undefined,
        "text",
      ),
    ).toEqual({ code: "InvalidRequest" });
  });
});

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
    { reasoning_effort: null },
    { chat_template_kwargs: { reasoning_effort: null } },
    { chat_template_kwargs: { enable_thinking: null } },
  ];
  for (const controls of invalidControls) {
    expect(bound({ ...textChat(), ...controls }, "text")).toEqual({ code: "InvalidRequest" });
    expect(bound({ ...toolChat(), ...controls }, "function-tools")).toEqual({
      code: "InvalidRequest",
    });
  }
});
