import { describe, expect, test } from "bun:test";

import {
  createCompletionTelemetryAccumulator,
  normaliseCompletionTelemetry,
  normaliseTelemetryRuntime,
} from "../../src/telemetry/completion-telemetry.js";

const chatCtx = { runtime: "llamacpp", ingress: "chat" } as const;

function normalise(
  payload: unknown,
  ctx: Partial<Parameters<typeof normaliseCompletionTelemetry>[1]> = {},
): ReturnType<typeof normaliseCompletionTelemetry> {
  return normaliseCompletionTelemetry(payload, { ...chatCtx, ...ctx });
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function expectDraftUnavailable(payload: unknown, reason: string): void {
  const record = normalise(payload);
  expect(record.draftProposed).toEqual({ status: "unavailable", reason });
  expect(record.draftAccepted).toEqual({ status: "unavailable", reason });
}

describe("normaliseTelemetryRuntime", () => {
  test("keeps gufo distinct from llamacpp", () => {
    expect(normaliseTelemetryRuntime("gufo")).toBe("gufo");
    expect(normaliseTelemetryRuntime("llamacpp")).toBe("llamacpp");
  });

  test("maps unrecognised runtimes to unknown", () => {
    expect(normaliseTelemetryRuntime("foo")).toBe("unknown");
  });
});

describe("normaliseCompletionTelemetry token fields", () => {
  test("reasoning tokens are unavailable when absent, never zero", () => {
    const record = normalise({ usage: { prompt_tokens: 8, completion_tokens: 4 } });
    expect(record.reasoningTokens.status).toBe("unavailable");
    expect(record.reasoningTokens).not.toEqual({
      status: "ok",
      value: 0,
      source: "usage.completion_tokens_details.reasoning_tokens",
    });
  });

  test("reasoning tokens report their usage source when present", () => {
    const record = normalise({
      usage: {
        prompt_tokens: 8,
        completion_tokens: 4,
        completion_tokens_details: { reasoning_tokens: 3 },
      },
    });
    expect(record.reasoningTokens).toEqual({
      status: "ok",
      value: 3,
      source: "usage.completion_tokens_details.reasoning_tokens",
    });
  });

  test.each(["kapitsa", "libosmos"] as const)(
    "%s reasoning_content without a usage token count is unavailable",
    (runtime) => {
      const record = normalise(
        { choices: [{ message: { reasoning_content: "a much longer reasoning trace" } }] },
        { runtime },
      );
      expect(record.reasoningTokens.status).toBe("unavailable");
    },
  );

  test("timings cache_n wins over usage cached_tokens and token fields report source paths", () => {
    const record = normalise({
      usage: {
        prompt_tokens: 20,
        completion_tokens: 8,
        prompt_tokens_details: { cached_tokens: 4 },
      },
      timings: { prompt_n: 19, cache_n: 6 },
    });
    expect(record.promptTokens).toEqual({
      status: "ok",
      value: 20,
      source: "usage.prompt_tokens",
    });
    expect(record.cachedPromptTokens).toEqual({
      status: "ok",
      value: 6,
      source: "timings.cache_n",
    });
    expect(record.completionTokens).toEqual({
      status: "ok",
      value: 8,
      source: "usage.completion_tokens",
    });
  });

  test("prompt tokens fall back to timings prompt_n", () => {
    const record = normalise({ timings: { prompt_n: 19 } });
    expect(record.promptTokens).toEqual({
      status: "ok",
      value: 19,
      source: "timings.prompt_n",
    });
  });

  test("client-facing Anthropic usage keys are not read", () => {
    const record = normalise(
      { usage: { input_tokens: 9, output_tokens: 4 } },
      { ingress: "messages" },
    );
    expect(record.promptTokens.status).toBe("unavailable");
    expect(record.completionTokens.status).toBe("unavailable");
  });

  test("cached prompt tokens fall back to usage prompt_tokens_details cached_tokens", () => {
    const record = normalise({
      usage: { prompt_tokens_details: { cached_tokens: 4 } },
    });
    expect(record.cachedPromptTokens).toEqual({
      status: "ok",
      value: 4,
      source: "usage.prompt_tokens_details.cached_tokens",
    });
  });
});

describe("normaliseCompletionTelemetry draft fields", () => {
  test("valid llama.cpp timings report proposed and accepted draft token source paths", () => {
    const record = normalise({ timings: { draft_n: 100, draft_n_accepted: 75 } });
    expect(record.draftProposed).toEqual({
      status: "ok",
      value: 100,
      source: "timings.draft_n",
    });
    expect(record.draftAccepted).toEqual({
      status: "ok",
      value: 75,
      source: "timings.draft_n_accepted",
    });
  });

  test("a partial earlier source falls through to a later valid source", () => {
    const record = normalise({
      timings: { draft_n: 12 },
      usage: { draft_tokens: 10, draft_tokens_accepted: 5 },
    });
    expect(record.draftProposed).toEqual({
      status: "ok",
      value: 10,
      source: "usage.draft_tokens",
    });
    expect(record.draftAccepted).toEqual({
      status: "ok",
      value: 5,
      source: "usage.draft_tokens_accepted",
    });
  });

  test("an accepted-only earlier source falls through to a later valid source", () => {
    const record = normalise({
      timings: { draft_n_accepted: 6 },
      usage: { draft_tokens: 10, draft_tokens_accepted: 5 },
    });
    expect(record.draftProposed).toEqual({
      status: "ok",
      value: 10,
      source: "usage.draft_tokens",
    });
    expect(record.draftAccepted).toEqual({
      status: "ok",
      value: 5,
      source: "usage.draft_tokens_accepted",
    });
  });

  test("acceptance of exactly one remains ok", () => {
    const record = normalise({ timings: { draft_n: 8, draft_n_accepted: 8 } });
    expect(record.draftProposed).toEqual({
      status: "ok",
      value: 8,
      source: "timings.draft_n",
    });
    expect(record.draftAccepted).toEqual({
      status: "ok",
      value: 8,
      source: "timings.draft_n_accepted",
    });
  });

  const unavailableCases: [string, unknown, string][] = [
    [
      "llamacpp accepted draft tokens above drafted",
      { timings: { draft_n: 100, draft_n_accepted: 120 } },
      "engine reported 120 accepted draft tokens of 100 drafted; acceptance cannot exceed 1",
    ],
    [
      "top-level usage accepted draft tokens above drafted",
      { usage: { draft_tokens: 10, draft_tokens_accepted: 11 } },
      "engine reported 11 accepted draft tokens of 10 drafted; acceptance cannot exceed 1",
    ],
    [
      "kapitsa accepted draft tokens above drafted",
      { usage: { kapitsa: { draft_tokens: 200, draft_tokens_accepted: 201 } } },
      "engine reported 201 accepted draft tokens of 200 drafted; acceptance cannot exceed 1",
    ],
    [
      "drafted tokens without an accepted count",
      { timings: { draft_n: 12 } },
      "engine reported 12 drafted tokens but no accepted draft token count",
    ],
    [
      "negative drafted tokens",
      { timings: { draft_n: -4, draft_n_accepted: 2 } },
      "engine reported -4 drafted tokens; a drafted token count must be a non-negative integer",
    ],
    [
      "fractional drafted tokens",
      { timings: { draft_n: 10.5, draft_n_accepted: 7 } },
      "engine reported 10.5 drafted tokens; a drafted token count must be a non-negative integer",
    ],
    [
      "negative accepted draft tokens",
      { timings: { draft_n: 10, draft_n_accepted: -1 } },
      "engine reported -1 accepted draft tokens of 10 drafted; an accepted draft token count must be a non-negative integer",
    ],
    [
      "fractional accepted draft tokens",
      { timings: { draft_n: 10, draft_n_accepted: 7.5 } },
      "engine reported 7.5 accepted draft tokens of 10 drafted; an accepted draft token count must be a non-negative integer",
    ],
    [
      "gufo drafted tokens without an accepted count",
      { usage: { gufo: { draft_tokens: 20 } } },
      "engine reported 20 drafted tokens but no accepted draft token count",
    ],
    [
      "zero drafted tokens",
      { timings: { draft_n: 0, draft_n_accepted: 0 } },
      "no draft tokens proposed",
    ],
    [
      "usage without draft fields",
      { usage: { prompt_tokens: 5, completion_tokens: 5 } },
      "engine reports no draft acceptance",
    ],
    [
      "a non-numeric drafted token count",
      { timings: { draft_n: "12", draft_n_accepted: 6 } },
      "engine reports no draft acceptance",
    ],
    [
      "a later zero-drafted source winning over an earlier partial source",
      { timings: { draft_n: 12 }, usage: { draft_tokens: 0 } },
      "no draft tokens proposed",
    ],
    [
      "a later impossible ratio winning over an earlier partial source",
      { timings: { draft_n: 12 }, usage: { draft_tokens: 10, draft_tokens_accepted: 11 } },
      "engine reported 11 accepted draft tokens of 10 drafted; acceptance cannot exceed 1",
    ],
    [
      "the first malformed source winning over a later partial source",
      {
        timings: { draft_n: -1, draft_n_accepted: 0 },
        usage: { kapitsa: { draft_tokens: 8 } },
      },
      "engine reported -1 drafted tokens; a drafted token count must be a non-negative integer",
    ],
    [
      "timings accepted tokens without a drafted count",
      { timings: { draft_n_accepted: 6 } },
      "engine reported 6 accepted draft tokens but no drafted token count",
    ],
    [
      "a null timings drafted count",
      { timings: { draft_n: null, draft_n_accepted: 6 } },
      "engine reported 6 accepted draft tokens but no drafted token count",
    ],
    [
      "usage accepted tokens without a drafted count",
      { usage: { draft_tokens_accepted: 7 } },
      "engine reported 7 accepted draft tokens but no drafted token count",
    ],
    [
      "gufo accepted tokens without a drafted count",
      { usage: { gufo: { draft_tokens_accepted: 9 } } },
      "engine reported 9 accepted draft tokens but no drafted token count",
    ],
    [
      "kapitsa accepted tokens without a drafted count",
      { usage: { kapitsa: { draft_tokens_accepted: 4 } } },
      "engine reported 4 accepted draft tokens but no drafted token count",
    ],
    [
      "an accepted-only source winning over a later partial source",
      { timings: { draft_n_accepted: 6 }, usage: { kapitsa: { draft_tokens: 8 } } },
      "engine reported 6 accepted draft tokens but no drafted token count",
    ],
    [
      "an earlier malformed source winning over a later accepted-only source",
      { timings: { draft_n: -1, draft_n_accepted: 0 }, usage: { draft_tokens_accepted: 5 } },
      "engine reported -1 drafted tokens; a drafted token count must be a non-negative integer",
    ],
    [
      "a later zero-drafted source winning over an earlier accepted-only source",
      { timings: { draft_n_accepted: 6 }, usage: { draft_tokens: 0 } },
      "no draft tokens proposed",
    ],
    [
      "a later impossible ratio winning over an earlier accepted-only source",
      {
        timings: { draft_n_accepted: 6 },
        usage: { draft_tokens: 10, draft_tokens_accepted: 11 },
      },
      "engine reported 11 accepted draft tokens of 10 drafted; acceptance cannot exceed 1",
    ],
    [
      "a non-numeric accepted count with no drafted count",
      { timings: { draft_n_accepted: "6" } },
      "engine reports no draft acceptance",
    ],
  ];

  test.each(unavailableCases)(
    "%s is unavailable with the acceptance reason",
    (_name, payload, reason) => {
      expectDraftUnavailable(payload, reason);
    },
  );
});

describe("normaliseCompletionTelemetry termination", () => {
  test.each([
    ["stop", "stop"],
    ["length", "length"],
    ["tool_calls", "tool_calls"],
    ["function_call", "tool_calls"],
    ["content_filter", "content_filter"],
    ["cancelled", "cancelled"],
    ["preempted", "preempted"],
    ["error", "error"],
  ] as const)("OpenAI finish_reason %s normalises to %s", (raw, reason) => {
    expect(normalise({ choices: [{ finish_reason: raw }] }).termination).toEqual({ reason });
  });

  test.each([
    ["end_turn", "stop"],
    ["max_tokens", "length"],
    ["tool_use", "tool_calls"],
    ["stop_sequence", "stop"],
  ] as const)("Anthropic stop_reason %s normalises to %s", (raw, reason) => {
    expect(normalise({ stop_reason: raw }, { ingress: "messages" }).termination).toEqual({
      reason,
    });
  });

  test("an unrecognised finish reason is unknown and keeps the raw value", () => {
    expect(normalise({ choices: [{ finish_reason: "weird" }] }).termination).toEqual({
      reason: "unknown",
      raw: "weird",
    });
  });

  test("a client abort wins over a finish reason", () => {
    expect(
      normalise({ choices: [{ finish_reason: "stop" }] }, { aborted: "client" }).termination,
    ).toEqual({ reason: "cancelled" });
  });

  test("a preemption wins over a finish reason", () => {
    expect(
      normalise({ choices: [{ finish_reason: "stop" }] }, { aborted: "preempted" }).termination,
    ).toEqual({ reason: "preempted" });
  });
});

describe("normaliseCompletionTelemetry tags and npu assist", () => {
  test.each([
    [{ clientEffort: "max", effectiveEffort: "xhigh" }],
    [{ clientEffort: "minimal", effectiveEffort: "off" }],
    [{ logicalModel: "qwen4-35b-a3b", effectiveEffort: "high" }],
  ] as const)("reasoning tags round-trip unchanged: %o", (reasoning) => {
    const record = normalise({}, { reasoning });
    expect(record.tags).toEqual(reasoning);
  });

  test("absent reasoning tags stay absent", () => {
    expect(normalise({}).tags).toEqual({});
  });

  test("npu assist is unavailable when absent", () => {
    expect(normalise({}).npuAssist.status).toBe("unavailable");
  });

  test("npu assist true is an ok numeric field", () => {
    expect(normalise({}, { npuAssist: true }).npuAssist).toEqual({
      status: "ok",
      value: 1,
      source: "ctx.npuAssist",
    });
  });

  test("npu assist false is an ok numeric field", () => {
    expect(normalise({}, { npuAssist: false }).npuAssist).toEqual({
      status: "ok",
      value: 0,
      source: "ctx.npuAssist",
    });
  });
});

describe("createCompletionTelemetryAccumulator", () => {
  test("a llama.cpp SSE stream yields the same record as the equivalent JSON body", () => {
    const finalChunk = {
      choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
      timings: {
        prompt_n: 12,
        cache_n: 5,
        predicted_n: 7,
        draft_n: 6,
        draft_n_accepted: 4,
      },
    };
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push(
      sse({ choices: [{ delta: { content: "hel" }, finish_reason: null, index: 0 }] }),
    );
    accumulator.push(
      sse({ choices: [{ delta: { content: "lo" }, finish_reason: null, index: 0 }] }),
    );
    accumulator.push(sse(finalChunk));

    expect(accumulator.finish()).toEqual(normalise(finalChunk));
  });

  test("an OpenAI include_usage SSE stream yields the same record as the equivalent JSON body", () => {
    const finalBody = {
      choices: [{ finish_reason: "stop" }],
      usage: {
        prompt_tokens: 9,
        completion_tokens: 4,
        prompt_tokens_details: { cached_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 1 },
      },
    };
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push(sse({ choices: [{ delta: { content: "hello" }, finish_reason: null }] }));
    accumulator.push(sse({ choices: [{ delta: {}, finish_reason: "stop" }], usage: null }));
    accumulator.push(sse({ choices: [], usage: finalBody.usage }));
    accumulator.push("data: [DONE]\n\n");

    expect(accumulator.finish()).toEqual(normalise(finalBody));
  });

  test("malformed frames are ignored", () => {
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push("data: {not json\n\n");
    accumulator.push("this is not a data frame\n\n");
    accumulator.push(
      sse({ choices: [{ finish_reason: "length" }], usage: { completion_tokens: 2 } }),
    );

    const record = accumulator.finish();
    expect(record.completionTokens).toEqual({
      status: "ok",
      value: 2,
      source: "usage.completion_tokens",
    });
    expect(record.termination).toEqual({ reason: "length" });
  });

  test("a usage frame split across two pushes is still read", () => {
    const frame = sse({
      choices: [{ finish_reason: "stop" }],
      usage: { prompt_tokens: 9, completion_tokens: 4 },
    });
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push(frame.slice(0, 20));
    accumulator.push(frame.slice(20));

    const record = accumulator.finish();
    expect(record.completionTokens).toEqual({
      status: "ok",
      value: 4,
      source: "usage.completion_tokens",
    });
    expect(record.termination).toEqual({ reason: "stop" });
  });

  test("a chunk boundary inside a CRLF frame separator keeps both frames", () => {
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push(`data: ${JSON.stringify({ usage: { completion_tokens: 3 } })}\r\n\r`);
    accumulator.push(
      `\ndata: ${JSON.stringify({ choices: [{ finish_reason: "length" }] })}\r\n\r\n`,
    );

    const record = accumulator.finish();
    expect(record.completionTokens).toEqual({
      status: "ok",
      value: 3,
      source: "usage.completion_tokens",
    });
    expect(record.termination).toEqual({ reason: "length" });
  });

  test("a last frame without a trailing blank line is read at finish", () => {
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push(
      `data: ${JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { completion_tokens: 2 } })}`,
    );

    const record = accumulator.finish();
    expect(record.completionTokens).toEqual({
      status: "ok",
      value: 2,
      source: "usage.completion_tokens",
    });
    expect(record.termination).toEqual({ reason: "stop" });
  });

  test("an oversized frame is dropped whole and later frames are still read", () => {
    const oversized = `: ${"x".repeat(2 * 1024 * 1024)}\n${sse({ choices: [{ finish_reason: "length" }] })}`;
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    for (let offset = 0; offset < oversized.length; offset += 64 * 1024) {
      accumulator.push(oversized.slice(offset, offset + 64 * 1024));
    }
    accumulator.push(sse({ usage: { completion_tokens: 5 } }));

    const record = accumulator.finish();
    expect(record.completionTokens).toEqual({
      status: "ok",
      value: 5,
      source: "usage.completion_tokens",
    });
    expect(record.termination).toEqual({ reason: "unknown" });
  });

  test("a separator that straddles an oversized-frame drop still ends that frame", () => {
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push(`: ${"x".repeat(2 * 1024 * 1024)}\n`);
    accumulator.push(`\n${sse({ usage: { completion_tokens: 5 } })}`);

    expect(accumulator.finish().completionTokens).toEqual({
      status: "ok",
      value: 5,
      source: "usage.completion_tokens",
    });
  });

  test("a streamed error frame ends as error, matching the equivalent JSON body", () => {
    const errorBody = { error: { message: "engine fault detail", type: "server_error" } };
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push(sse({ choices: [{ delta: { content: "hel" }, finish_reason: null }] }));
    accumulator.push(sse(errorBody));

    const record = accumulator.finish();
    expect(record.termination).toEqual({ reason: "error" });
    expect(record.termination).toEqual(normalise(errorBody).termination);
    expect(JSON.stringify(record)).not.toContain("engine fault detail");
  });

  test("a llama.cpp error line ends as error", () => {
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push(sse({ choices: [{ delta: { content: "hel" }, finish_reason: null }] }));
    accumulator.push(
      `error: ${JSON.stringify({ code: 500, message: "engine fault", type: "server_error" })}\n\n`,
    );

    expect(accumulator.finish().termination).toEqual({ reason: "error" });
  });

  test("a null streamed error field is not an error", () => {
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push(sse({ choices: [{ delta: {}, finish_reason: null }], error: null }));

    expect(accumulator.finish().termination).toEqual({ reason: "unknown" });
  });

  test("a client abort wins over a streamed error", () => {
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    accumulator.push(sse({ error: { message: "engine fault" } }));

    expect(accumulator.finish("client").termination).toEqual({ reason: "cancelled" });
  });

  test("finish abort classifies client cancellation and preemption", () => {
    const client = createCompletionTelemetryAccumulator(chatCtx);
    client.push(sse({ choices: [{ finish_reason: "stop" }] }));
    expect(client.finish("client").termination).toEqual({ reason: "cancelled" });

    const preempted = createCompletionTelemetryAccumulator(chatCtx);
    preempted.push(sse({ choices: [{ finish_reason: "stop" }] }));
    expect(preempted.finish("preempted").termination).toEqual({ reason: "preempted" });
  });

  test("ten thousand content frames leave no content for the finished record", () => {
    const accumulator = createCompletionTelemetryAccumulator(chatCtx);
    let index = 0;
    while (index < 10_000) {
      accumulator.push(
        sse({
          choices: [
            {
              delta: {
                content: `content delta ${String(index)} ${"x".repeat(32)}`,
                reasoning_content: "hidden",
              },
              finish_reason: null,
            },
          ],
        }),
      );
      index += 1;
    }
    accumulator.push(
      sse({ choices: [{ finish_reason: "stop" }], usage: { completion_tokens: 10_000 } }),
    );

    const record = accumulator.finish();
    expect(record.completionTokens).toEqual({
      status: "ok",
      value: 10_000,
      source: "usage.completion_tokens",
    });
    expect(record.reasoningTokens.status).toBe("unavailable");
    expect(JSON.stringify(record)).not.toContain("content delta");
    expect(JSON.stringify(record)).not.toContain("hidden");
  });
});
