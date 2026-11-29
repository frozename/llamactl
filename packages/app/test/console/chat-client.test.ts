// packages/app/test/console/chat-client.test.ts
// Issue #335 (batch 90) — pins the console chat client: the node-scoped
// request shape, the engine error code to copy mapping (plus the 401
// invalid_session side effect on the shared session store), the SSE frame
// parser (cross-read reassembly, multi-line data payloads, [DONE] ending the
// read, the unterminated-buffer guard) and the usage/timing reducer behind
// ChatProgress.rate. Hermetic by construction: fetch is a stub handing back a
// hand-built ReadableStream and performance.now is a scripted counter, so no
// timer, sleep or socket is involved.

import { afterEach, describe, expect, test } from "bun:test";

import type { ChatProgress } from "../../src/console/chat-client";

import { loadChatModels, streamChat } from "../../src/console/chat-client";
import { consoleSessionStore } from "../../src/console/session-store";

const NODE = "node-a";
const MODEL = "llama-3.1-8b";
const ONE_MIB = 1024 * 1024;
const CLOSED_EARLY = "The connection closed before the reply finished.";
const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_NOW = performance.now.bind(performance);

const encoder = new TextEncoder();

interface FetchCall {
  readonly init: RequestInit | undefined;
  readonly input: string;
}

interface StreamRun {
  readonly error: Error | null;
  readonly snapshots: readonly ChatProgress[];
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  performance.now = ORIGINAL_NOW;
  consoleSessionStore.reset();
});

function frame(payload: string): string {
  return `data: ${payload}\n\n`;
}

function crlfFrame(payload: string): string {
  return `data: ${payload}\r\n\r\n`;
}

function jsonFrame(value: unknown): string {
  return frame(JSON.stringify(value));
}

function textFrame(text: string): string {
  return jsonFrame({ choices: [{ delta: { content: text } }] });
}

function finishFrame(text: string): string {
  return jsonFrame({ choices: [{ delta: { content: text }, finish_reason: "stop" }] });
}

function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller): void {
      const chunk = chunks[index];
      index += 1;
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunk));
    },
  });
}

function stubFetch(handle: () => Response): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = ((input: string | URL, init?: RequestInit) => {
    calls.push({ init, input: typeof input === "string" ? input : input.href });
    return Promise.resolve(handle());
  }) as unknown as typeof fetch;
  return calls;
}

// The scripted counter repeats its last value, so a test only lists the reads
// it cares about and every later text delta still gets a deterministic stamp.
function stubPerformance(...times: number[]): void {
  let index = 0;
  let stamp = 0;
  performance.now = (): number => {
    const next = times[index];
    if (next !== undefined) {
      index += 1;
      stamp = next;
    }
    return stamp;
  };
}

function splitEvery(text: string, size: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > size) {
    chunks.push(rest.slice(0, size));
    rest = rest.slice(size);
  }
  if (rest.length > 0) {
    chunks.push(rest);
  }
  return chunks;
}

async function attemptStream(chunks: readonly string[]): Promise<StreamRun> {
  const snapshots: ChatProgress[] = [];
  stubFetch(() => new Response(streamOf(chunks), { status: 200 }));
  let error: Error | null = null;
  try {
    await streamChat(NODE, MODEL, [], new AbortController().signal, (progress) => {
      snapshots.push(progress);
    });
  } catch (cause) {
    error = cause instanceof Error ? cause : new Error("the client threw a non-error value");
  }
  return { error, snapshots };
}

async function runStream(chunks: readonly string[]): Promise<readonly ChatProgress[]> {
  const run = await attemptStream(chunks);
  expect(run.error).toBeNull();
  return run.snapshots;
}

function repliesOf(snapshots: readonly ChatProgress[]): string[] {
  return snapshots.map((snapshot) => snapshot.reply);
}

// The reducer cases below are about usage and timing, not about the parser,
// so the trailing [DONE] just satisfies the finished guard. It emits no
// progress and never reads the clock.
async function runReducerStream(chunks: readonly string[]): Promise<readonly ChatProgress[]> {
  return await runStream([...chunks, frame("[DONE]")]);
}

const discarded: ChatProgress[] = [];

function discardProgress(progress: ChatProgress): void {
  discarded.push(progress);
}

function runCompletions(): Promise<void> {
  return streamChat(NODE, MODEL, [], new AbortController().signal, discardProgress);
}

function runModels(): Promise<string[]> {
  return loadChatModels(NODE, new AbortController().signal);
}

// bun:test types `.rejects` as returning void, so the rejection is captured
// explicitly instead of awaiting expect().rejects.
async function rejectionMessage(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (cause) {
    return cause instanceof Error ? cause.message : "the call threw a non-error value";
  }
  return "the call resolved";
}

describe("chat client request shape (#335)", () => {
  test("POSTs the model plus messages to the node-scoped completions URL", async () => {
    const signal = new AbortController().signal;
    const statuses: number[] = [];
    const snapshots: ChatProgress[] = [];
    const calls = stubFetch(() => new Response(streamOf([frame("[DONE]")]), { status: 200 }));

    await streamChat(
      "node/1",
      MODEL,
      [{ content: "hi", role: "user" }],
      signal,
      (progress) => {
        snapshots.push(progress);
      },
      (status) => {
        statuses.push(status);
      },
    );

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.input).toBe("/api/n/node%2F1/chat/completions");
    expect(call.init?.method).toBe("POST");
    expect(call.init?.headers).toEqual({ "content-type": "application/json" });
    expect(call.init?.body).toBe(
      JSON.stringify({ model: MODEL, messages: [{ content: "hi", role: "user" }] }),
    );
    expect(call.init?.signal).toBe(signal);
    expect(statuses).toEqual([200]);
    expect(snapshots).toHaveLength(0);
  });

  test("reports a failure status before rejecting", async () => {
    const statuses: number[] = [];
    stubFetch(() => new Response(JSON.stringify({ error: "model_busy" }), { status: 429 }));

    const message = await rejectionMessage(
      streamChat(NODE, MODEL, [], new AbortController().signal, discardProgress, (status) => {
        statuses.push(status);
      }),
    );

    expect(message).toBe("The model is busy. Try again in a moment.");
    expect(statuses).toEqual([429]);
  });

  test("rejects an ok response that carries no body", async () => {
    const statuses: number[] = [];
    stubFetch(() => new Response(null, { status: 200 }));

    const message = await rejectionMessage(
      streamChat(NODE, MODEL, [], new AbortController().signal, discardProgress, (status) => {
        statuses.push(status);
      }),
    );

    expect(message).toBe("The model returned an empty stream.");
    expect(statuses).toEqual([200]);
  });

  test("loadChatModels reads the model list from the models URL", async () => {
    const signal = new AbortController().signal;
    const calls = stubFetch(
      () => new Response(JSON.stringify({ models: ["a", "b"] }), { status: 200 }),
    );

    const models = await loadChatModels("node a", signal);
    expect(models).toEqual(["a", "b"]);

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.input).toBe("/api/n/node%20a/chat/models");
    expect(call.init?.signal).toBe(signal);
    expect(call.init?.method).toBeUndefined();
  });
});

describe("chat client error mapping (#335)", () => {
  const copies: readonly (readonly [string, string])[] = [
    ["chat_request_too_large", "This conversation is too large. Start a new chat."],
    ["model_busy", "The model is busy. Try again in a moment."],
    ["model_unavailable", "The model is no longer available on this node."],
    [
      "model_rejected_chat",
      "The model rejected this conversation. Try a shorter message or another model.",
    ],
  ];

  test("maps each known engine error code to its own copy", async () => {
    for (const [code, copy] of copies) {
      stubFetch(() => new Response(JSON.stringify({ error: code }), { status: 503 }));
      expect(await rejectionMessage(runCompletions())).toBe(copy);
    }
  });

  test("falls back to the generic copy for an unknown code or a missing body", async () => {
    stubFetch(() => new Response(JSON.stringify({ error: "engine_exploded" }), { status: 500 }));
    expect(await rejectionMessage(runCompletions())).toBe("Could not reach the model.");

    stubFetch(() => new Response("upstream died", { status: 502 }));
    expect(await rejectionMessage(runCompletions())).toBe("Could not reach the model.");
  });

  test("uses the models copy only when a models failure has no known code", async () => {
    stubFetch(() => new Response(JSON.stringify({ error: "engine_exploded" }), { status: 500 }));
    expect(await rejectionMessage(runModels())).toBe("Could not load models for this node.");

    stubFetch(() => new Response("upstream died", { status: 502 }));
    expect(await rejectionMessage(runModels())).toBe("Could not load models for this node.");

    // A known code wins over the resource-specific fallback copy.
    stubFetch(() => new Response(JSON.stringify({ error: "model_busy" }), { status: 503 }));
    expect(await rejectionMessage(runModels())).toBe("The model is busy. Try again in a moment.");
  });

  test("marks the session store only for a 401 invalid_session", async () => {
    stubFetch(() => new Response(JSON.stringify({ error: "invalid_session" }), { status: 401 }));
    expect(await rejectionMessage(runCompletions())).toBe("Could not reach the model.");
    expect(consoleSessionStore.isInvalid()).toBe(true);
  });

  test("marks the session store from the models call too", async () => {
    stubFetch(() => new Response(JSON.stringify({ error: "invalid_session" }), { status: 401 }));
    expect(await rejectionMessage(runModels())).toBe("Could not load models for this node.");
    expect(consoleSessionStore.isInvalid()).toBe(true);
  });

  test("leaves the session store alone for other statuses and unreadable bodies", async () => {
    stubFetch(() => new Response(JSON.stringify({ error: "invalid_session" }), { status: 500 }));
    expect(await rejectionMessage(runCompletions())).toBe("Could not reach the model.");

    stubFetch(() => new Response("", { status: 401 }));
    expect(await rejectionMessage(runCompletions())).toBe("Could not reach the model.");

    stubFetch(() => new Response(JSON.stringify({ error: "model_busy" }), { status: 401 }));
    expect(await rejectionMessage(runCompletions())).toBe(
      "The model is busy. Try again in a moment.",
    );

    expect(consoleSessionStore.isInvalid()).toBe(false);
  });
});

describe("chat client stream parsing (#335)", () => {
  test("accumulates reply text and stops at the finish reason", async () => {
    const snapshots = await runStream([textFrame("Hel"), textFrame("lo"), finishFrame("!")]);
    expect(repliesOf(snapshots)).toEqual(["Hel", "Hello", "Hello!"]);
  });

  test("reassembles frames torn across reads", async () => {
    const wire = textFrame("Hel") + textFrame("lo") + finishFrame("!");
    const snapshots = await runStream(splitEvery(wire, 7));
    expect(repliesOf(snapshots)).toEqual(["Hel", "Hello", "Hello!"]);
  });

  test("accepts CRLF frame separators", async () => {
    const snapshots = await runStream([
      crlfFrame(JSON.stringify({ choices: [{ delta: { content: "by" } }] })),
      crlfFrame(
        JSON.stringify({ choices: [{ delta: { content: "\r\n line" }, finish_reason: "stop" }] }),
      ),
    ]);
    expect(repliesOf(snapshots)).toEqual(["by", "by\r\n line"]);
  });

  test("joins a multi-line data payload into one document", async () => {
    const snapshots = await runStream([
      'data: {"choices":[{"delta":\ndata: {"content":"split"}}]}\n\n',
      finishFrame(" end"),
    ]);
    expect(repliesOf(snapshots)).toEqual(["split", "split end"]);
  });

  // The join separator is part of the document: gluing the lines would merge
  // the two numbers into one token and silently change the frame.
  test("joins data lines with a newline, not by gluing tokens", async () => {
    const run = await attemptStream([
      'data: {"choices":[{"delta":{"content":"a"},"finish_reason":"stop"}],"usage":{"completion_tokens":1\ndata: 0}}\n\n',
    ]);
    expect(run.error?.message).toBe("The model sent an invalid stream frame.");
  });

  test("ignores comments, event and id lines", async () => {
    const snapshots = await runStream([
      `: keep-alive\nevent: chat\nid: 42\ndata: ${JSON.stringify({
        choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
      })}\n\n`,
    ]);
    expect(repliesOf(snapshots)).toEqual(["ok"]);
  });

  test("emits nothing for frames with an empty data payload", async () => {
    const snapshots = await runStream(["data:\n\n", "data:   \n\n", finishFrame("x")]);
    expect(repliesOf(snapshots)).toEqual(["x"]);
  });

  test("ends the stream at [DONE] without a finish reason and ignores later frames", async () => {
    const snapshots = await runStream([
      textFrame("a"),
      frame("[DONE]"),
      textFrame("never read"),
      jsonFrame({ error: { code: "engine_exploded" } }),
    ]);
    expect(repliesOf(snapshots)).toEqual(["a"]);
  });

  test("matches [DONE] with no space after the colon", async () => {
    const snapshots = await runStream(["data:[DONE]\n\n"]);
    expect(snapshots).toHaveLength(0);
  });

  test("a finish reason does not stop the read; text keeps appending", async () => {
    const snapshots = await runStream([finishFrame("a"), textFrame("b")]);
    expect(repliesOf(snapshots)).toEqual(["a", "ab"]);
  });

  test("reads only the first choice of a frame", async () => {
    const run = await attemptStream([
      jsonFrame({
        choices: [
          { delta: { content: "first" } },
          { delta: { content: "second" }, finish_reason: "stop" },
        ],
      }),
    ]);
    expect(repliesOf(run.snapshots)).toEqual(["first"]);
    expect(run.error?.message).toBe(CLOSED_EARLY);
  });

  test("rejects a frame that is not JSON", async () => {
    const run = await attemptStream([frame('{"choices":[{"delta":')]);
    expect(run.error?.message).toBe("The model sent an invalid stream frame.");
  });

  test("rejects a frame carrying an error field, including a null one", async () => {
    const withPayload = await attemptStream([jsonFrame({ error: { code: "engine_exploded" } })]);
    expect(withPayload.error?.message).toBe("The model stopped with an error.");

    const asNull = await attemptStream([jsonFrame({ error: null })]);
    expect(asNull.error?.message).toBe("The model stopped with an error.");
  });

  test("rejects when the stream ends before the reply finished", async () => {
    const run = await attemptStream([textFrame("truncated")]);
    expect(repliesOf(run.snapshots)).toEqual(["truncated"]);
    expect(run.error?.message).toBe(CLOSED_EARLY);
  });

  test("drops a trailing frame that never got its blank line", async () => {
    const partial = `data: ${JSON.stringify({
      choices: [{ delta: { content: "hi" }, finish_reason: "stop" }],
    })}`;
    const run = await attemptStream([textFrame("a"), partial]);
    expect(repliesOf(run.snapshots)).toEqual(["a"]);
    expect(run.error?.message).toBe(CLOSED_EARLY);
  });

  // The comment-only filler keeps the guard about buffer growth rather than
  // about JSON validity: the payload never reaches the parser.
  test("buffers up to exactly 1 MiB and refuses one byte more", async () => {
    const atLimit = await attemptStream([":".repeat(ONE_MIB), "\n\n" + finishFrame("done")]);
    expect(atLimit.error).toBeNull();
    expect(repliesOf(atLimit.snapshots)).toEqual(["done"]);

    const overLimit = await attemptStream([":".repeat(ONE_MIB + 1)]);
    expect(overLimit.error?.message).toBe("The model sent an oversized stream frame.");
  });
});

describe("chat client progress and rate (#335)", () => {
  test("records engine timings as the authoritative rate", async () => {
    stubPerformance(1000, 9000);
    const snapshots = await runReducerStream([
      jsonFrame({
        choices: [{ delta: { content: "a" } }],
        timings: { predicted_per_second: 37.5 },
        usage: { completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 4 } },
      }),
    ]);
    const last = snapshots.at(-1);
    expect(last?.reply).toBe("a");
    expect(last?.outputTokens).toBe(10);
    expect(last?.reasoningTokens).toBe(4);
    expect(last?.rate).toEqual({ source: "engine", value: 37.5 });
  });

  test("an engine rate is sticky and is never replaced by a stream rate", async () => {
    stubPerformance(1000, 5000);
    const snapshots = await runReducerStream([
      jsonFrame({
        choices: [{ delta: { content: "a" } }],
        timings: { predicted_per_second: 37.5 },
      }),
      jsonFrame({ choices: [{ delta: { content: "b" } }], usage: { completion_tokens: 20 } }),
    ]);
    expect(snapshots[0]?.rate).toEqual({ source: "engine", value: 37.5 });
    expect(snapshots.at(-1)?.rate).toEqual({ source: "engine", value: 37.5 });
    expect(snapshots.at(-1)?.outputTokens).toBe(20);
  });

  test("derives a stream rate from the token count and the text window", async () => {
    stubPerformance(1000, 1500);
    const snapshots = await runReducerStream([
      textFrame("a"),
      jsonFrame({ choices: [{ delta: { content: "b" } }], usage: { completion_tokens: 11 } }),
    ]);
    expect(snapshots[0]?.rate).toBeUndefined();
    expect(snapshots.at(-1)?.rate).toEqual({ source: "stream", value: 20 });
  });

  test("ignores a zero engine rate when computing the stream rate", async () => {
    stubPerformance(1000, 1500);
    const snapshots = await runReducerStream([
      textFrame("a"),
      jsonFrame({
        choices: [{ delta: { content: "b" } }],
        timings: { predicted_per_second: 0 },
        usage: { completion_tokens: 11 },
      }),
    ]);
    expect(snapshots.at(-1)?.rate).toEqual({ source: "stream", value: 20 });
  });

  test("reports no rate for a buffered reply that arrives in one window", async () => {
    stubPerformance(1000);
    const snapshots = await runReducerStream([
      textFrame("a"),
      textFrame("b"),
      jsonFrame({ choices: [{ delta: { content: "c" } }], usage: { completion_tokens: 11 } }),
    ]);
    const last = snapshots.at(-1);
    expect(last?.outputTokens).toBe(11);
    expect(last?.rate).toBeUndefined();
  });

  test("reports no stream rate for a text window just under 100 ms", async () => {
    stubPerformance(1000, 1099);
    const snapshots = await runReducerStream([
      textFrame("a"),
      jsonFrame({ choices: [{ delta: { content: "b" } }], usage: { completion_tokens: 11 } }),
    ]);
    expect(snapshots.at(-1)?.outputTokens).toBe(11);
    expect(snapshots.at(-1)?.rate).toBeUndefined();
  });

  test("derives a stream rate for a text window of exactly 100 ms", async () => {
    stubPerformance(1000, 1100);
    const snapshots = await runReducerStream([
      textFrame("a"),
      jsonFrame({ choices: [{ delta: { content: "b" } }], usage: { completion_tokens: 11 } }),
    ]);
    expect(snapshots.at(-1)?.rate).toEqual({ source: "stream", value: 100 });
  });

  test("reports no rate below two output tokens", async () => {
    stubPerformance(1000, 1500);
    const snapshots = await runReducerStream([
      textFrame("a"),
      jsonFrame({ choices: [{ delta: { content: "b" } }], usage: { completion_tokens: 1 } }),
    ]);
    expect(snapshots.at(-1)?.outputTokens).toBe(1);
    expect(snapshots.at(-1)?.rate).toBeUndefined();
  });

  test("ignores usage numbers that are not non-negative finite numbers", async () => {
    stubPerformance(1000, 1500);
    const snapshots = await runReducerStream([
      textFrame("a"),
      jsonFrame({
        choices: [{ delta: { content: "b" } }],
        timings: { predicted_per_second: -2 },
        usage: { completion_tokens: -5, completion_tokens_details: { reasoning_tokens: "12" } },
      }),
    ]);
    const last = snapshots.at(-1);
    expect(last?.outputTokens).toBeUndefined();
    expect(last?.reasoningTokens).toBeUndefined();
    expect(last?.rate).toBeUndefined();
  });

  test("keeps a zero token count as a recorded value", async () => {
    stubPerformance(1000, 1500);
    const snapshots = await runReducerStream([
      textFrame("a"),
      jsonFrame({ choices: [{ delta: { content: "b" } }], usage: { completion_tokens: 0 } }),
    ]);
    expect(snapshots.at(-1)?.outputTokens).toBe(0);
  });

  test("textless frames never move the timing window", async () => {
    stubPerformance(1000, 2000, 9000);
    const snapshots = await runReducerStream([
      textFrame("a"),
      jsonFrame({ choices: [{ delta: {} }] }),
      jsonFrame({ choices: [{ delta: { content: "b" } }], usage: { completion_tokens: 11 } }),
    ]);
    expect(snapshots.at(-1)?.rate).toEqual({ source: "stream", value: 10 });
  });

  test("prefers reasoning_content over reasoning and skips non-string deltas", async () => {
    const snapshots = await runReducerStream([
      jsonFrame({ choices: [{ delta: { reasoning_content: "th" } }] }),
      jsonFrame({ choices: [{ delta: { content: "Hi", reasoning: "ink" } }] }),
      jsonFrame({ choices: [{ delta: { reasoning: "ignored", reasoning_content: 7 } }] }),
      jsonFrame({ choices: [{ delta: { content: 42, reasoning: true } }] }),
    ]);
    expect(repliesOf(snapshots)).toEqual(["", "Hi", "Hi", "Hi"]);
    expect(snapshots.map((snapshot) => snapshot.reasoning)).toEqual([
      "th",
      "think",
      "think",
      "think",
    ]);
  });

  test("hands out a fresh snapshot per frame", async () => {
    const snapshots = await runReducerStream([textFrame("Hel"), finishFrame("lo")]);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).not.toBe(snapshots[1]);
    expect(snapshots[0]?.reply).toBe("Hel");
    expect(snapshots.at(-1)?.reply).toBe("Hello");
  });
});
