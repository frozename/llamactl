// #1664 conformance pins for the included relay: tool-call frames pass
// through unbuffered and in order, the request limits hold with empty error
// bodies, and the forwarded upstream header set stays at the swapped
// authorization, content-type and idempotency-key. The fake upstream is
// local only; no provider calls.
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { generateToken } from "../src/server/auth.js";
import { startAgentServer } from "../src/server/serve.js";

const MIB = 1024 * 1024;

type ScopedToken = ReturnType<typeof generateToken>;

interface UpstreamCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

interface StreamPlan {
  frames: readonly string[];
  release: Promise<void>;
}

interface UpstreamState {
  calls: UpstreamCall[];
  plan: StreamPlan | null;
  hang: boolean;
  upstreamAborted: boolean;
  upstreamFinished: boolean;
}

interface Fixture {
  origin: string;
  principal: ScopedToken;
  discovery: ScopedToken;
  upstreamToken: string;
  state: UpstreamState;
  stop: () => Promise<void>;
}

function createFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "included-tools-"));
  const operator = generateToken();
  const principal = generateToken();
  const discovery = generateToken();
  const upstream = generateToken();
  const state: UpstreamState = {
    calls: [],
    plan: null,
    hang: false,
    upstreamAborted: false,
    upstreamFinished: false,
  };
  const encoder = new TextEncoder();
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const headers: Record<string, string> = {};
      for (const [name, value] of req.headers) {
        headers[name] = value;
      }
      const body = await req.text();
      state.calls.push({ method: req.method, path: new URL(req.url).pathname, headers, body });
      if (state.hang) {
        await new Promise<void>((resolve) => {
          req.signal.addEventListener(
            "abort",
            () => {
              state.upstreamAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return new Response(null, { status: 504 });
      }
      const plan = state.plan;
      if (plan === null) {
        return Response.json({ object: "fake" });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(encoder.encode(plan.frames[0] ?? ""));
          void plan.release.then(() => {
            for (const frame of plan.frames.slice(1)) {
              controller.enqueue(encoder.encode(frame));
            }
            controller.close();
            state.upstreamFinished = true;
          });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const tokenFile = join(dir, "gateway-token");
  writeFileSync(tokenFile, upstream.token, { mode: 0o600 });
  const configPath = join(dir, "relay.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      schemaVersion: 1,
      port: fake.port,
      clients: [
        { tokenHash: principal.hash, tokenFile },
        { tokenHash: discovery.hash, tokenFile, discoveryOnly: true },
      ],
    }),
  );
  const original = process.env["LLAMACTL_INCLUDED_RELAY_FILE"];
  process.env["LLAMACTL_INCLUDED_RELAY_FILE"] = configPath;
  const agent = startAgentServer({ tokenHash: operator.hash });
  const stop = async (): Promise<void> => {
    if (original === undefined) delete process.env["LLAMACTL_INCLUDED_RELAY_FILE"];
    else process.env["LLAMACTL_INCLUDED_RELAY_FILE"] = original;
    await agent.stop();
    await fake.stop(true);
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    origin: agent.url,
    principal,
    discovery,
    upstreamToken: upstream.token,
    state,
    stop,
  };
}

function sseFrames(events: readonly (readonly [string, unknown])[]): string[] {
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function messagesToolFrames(): string[] {
  return sseFrames([
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_synthetic",
          type: "message",
          role: "assistant",
          model: "test-model",
          content: [],
          stop_reason: null,
        },
      },
    ],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_synthetic", name: "get_weather", input: {} },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"location":' },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '"Oslo"}' },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null } },
    ],
    ["message_stop", { type: "message_stop" }],
  ]);
}

function responsesToolFrames(): string[] {
  return sseFrames([
    [
      "response.created",
      {
        type: "response.created",
        response: { id: "resp_synthetic", object: "response", status: "in_progress", output: [] },
      },
    ],
    [
      "response.output_item.added",
      {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_synthetic",
          call_id: "call_synthetic",
          name: "get_weather",
          arguments: "",
        },
      },
    ],
    [
      "response.function_call_arguments.delta",
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_synthetic",
        output_index: 0,
        delta: '{"location":',
      },
    ],
    [
      "response.function_call_arguments.delta",
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_synthetic",
        output_index: 0,
        delta: '"Oslo"}',
      },
    ],
    [
      "response.output_item.done",
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_synthetic",
          call_id: "call_synthetic",
          name: "get_weather",
          arguments: '{"location":"Oslo"}',
        },
      },
    ],
    [
      "response.completed",
      {
        type: "response.completed",
        response: { id: "resp_synthetic", object: "response", status: "completed", output: [] },
      },
    ],
  ]);
}

// The upstream emits the first frame and then stalls on `release`. The client
// must already hold that frame while the upstream is still mid-stream, and the
// concatenated bytes must equal the frames exactly, in order.
async function assertToolFramesStream(
  fixture: Fixture,
  route: string,
  frames: readonly string[],
): Promise<void> {
  let release!: () => void;
  fixture.state.plan = {
    frames,
    release: new Promise<void>((resolve) => {
      release = resolve;
    }),
  };
  const res = await fetch(fixture.origin + "/included/v1/" + route, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + fixture.principal.token,
    },
    body: JSON.stringify({ model: "test-model", stream: true }),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  expect(res.body).not.toBeNull();
  const reader = res.body?.getReader();
  const first = await Promise.race([
    reader?.read() ?? Promise.resolve(null),
    Bun.sleep(3000).then((): null => null),
  ]);
  if (first === null) {
    throw new Error("relay buffered the first tool frame; the upstream was still mid-stream");
  }
  expect(fixture.state.upstreamFinished).toBe(false);
  expect(fixture.state.calls.length).toBe(1);
  release();
  const decoder = new TextDecoder();
  let text = decoder.decode(first.value);
  for (;;) {
    const next = await reader?.read();
    if (next === undefined || next.done) break;
    text += decoder.decode(next.value, { stream: true });
  }
  text += decoder.decode();
  expect(text).toBe(frames.join(""));
  expect(fixture.state.upstreamFinished).toBe(true);
}

test("messages tool_use frames reach the client unbuffered and in order", async () => {
  const fixture = createFixture();
  try {
    await assertToolFramesStream(fixture, "messages", messagesToolFrames());
  } finally {
    await fixture.stop();
  }
});

test("responses output_item frames reach the client unbuffered and in order", async () => {
  const fixture = createFixture();
  try {
    await assertToolFramesStream(fixture, "responses", responsesToolFrames());
  } finally {
    await fixture.stop();
  }
});

test("non-JSON content type and content-encoding are refused with 415 and an empty body", async () => {
  const fixture = createFixture();
  try {
    const post = (headers: Record<string, string>, body: string): Promise<Response> =>
      fetch(fixture.origin + "/included/v1/messages", {
        method: "POST",
        headers: { authorization: "Bearer " + fixture.principal.token, ...headers },
        body,
      });
    const plain = await post({ "content-type": "text/plain" }, "not json");
    expect(plain.status).toBe(415);
    expect(await plain.text()).toBe("");
    const encoded = await post(
      { "content-type": "application/json", "content-encoding": "gzip" },
      "{}",
    );
    expect(encoded.status).toBe(415);
    expect(await encoded.text()).toBe("");
    expect(fixture.state.calls.length).toBe(0);
  } finally {
    await fixture.stop();
  }
});

test("a chunked body without Content-Length is refused with 413 and an empty body", async () => {
  const fixture = createFixture();
  try {
    const stream = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ model: "test-model" })));
        controller.close();
      },
    });
    const res = await fetch(fixture.origin + "/included/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + fixture.principal.token,
      },
      body: stream,
    });
    expect(res.status).toBe(413);
    expect(await res.text()).toBe("");
    expect(fixture.state.calls.length).toBe(0);
  } finally {
    await fixture.stop();
  }
});

test("a body above 1 MiB is refused with 413 and an empty body at the boundary", async () => {
  const paddedJsonBody = (bytes: number): string => {
    const shell = JSON.stringify({ model: "test-model", pad: "" });
    const body = JSON.stringify({ model: "test-model", pad: "x".repeat(bytes - shell.length) });
    if (body.length !== bytes) throw new Error("fixture body length drift");
    return body;
  };
  const fixture = createFixture();
  try {
    const post = (body: string): Promise<Response> =>
      fetch(fixture.origin + "/included/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + fixture.principal.token,
        },
        body,
      });
    const exact = await post(paddedJsonBody(MIB));
    expect(exact.status).toBe(200);
    expect(fixture.state.calls[0]?.body.length).toBe(MIB);
    const over = await post(paddedJsonBody(MIB + 1));
    expect(over.status).toBe(413);
    expect(await over.text()).toBe("");
    expect(fixture.state.calls.length).toBe(1);
  } finally {
    await fixture.stop();
  }
});

test("x-api-key alone authenticates, bearer plus key is 401 and discovery-only POST is 403", async () => {
  const fixture = createFixture();
  try {
    const post = (headers: Record<string, string>): Promise<Response> =>
      fetch(fixture.origin + "/included/v1/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "test-model" }),
      });
    const byKey = await post({
      "content-type": "application/json",
      "x-api-key": fixture.principal.token,
    });
    expect(byKey.status).toBe(200);
    expect(fixture.state.calls[0]?.headers["authorization"]).toBe(
      "Bearer " + fixture.upstreamToken,
    );
    const both = await post({
      "content-type": "application/json",
      authorization: "Bearer " + fixture.principal.token,
      "x-api-key": fixture.principal.token,
    });
    expect(both.status).toBe(401);
    expect(await both.text()).toBe("");
    const discovery = await post({
      "content-type": "application/json",
      authorization: "Bearer " + fixture.discovery.token,
    });
    expect(discovery.status).toBe(403);
    expect(await discovery.text()).toBe("");
    expect(fixture.state.calls.length).toBe(1);
  } finally {
    await fixture.stop();
  }
});

test("beta and SDK headers are dropped; only the swapped trio reaches the upstream", async () => {
  const fixture = createFixture();
  try {
    const res = await fetch(fixture.origin + "/included/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        authorization: "Bearer " + fixture.principal.token,
        "idempotency-key": "trial-1664",
        "anthropic-beta": "token-efficient-tools-2025-02-19",
        "anthropic-version": "2023-06-01",
        "x-stainless-lang": "js",
        "x-consumer": "forged",
      },
      body: JSON.stringify({ model: "test-model" }),
    });
    expect(res.status).toBe(200);
    const headers = fixture.state.calls[0]?.headers ?? {};
    expect(headers["authorization"]).toBe("Bearer " + fixture.upstreamToken);
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["idempotency-key"]).toBe("trial-1664");
    expect("anthropic-beta" in headers).toBe(false);
    expect("anthropic-version" in headers).toBe(false);
    expect("x-consumer" in headers).toBe(false);
    for (const name of Object.keys(headers)) {
      expect(name.startsWith("x-stainless")).toBe(false);
    }
    // The runtime adds transport headers of its own; everything else the
    // upstream sees must be exactly the swapped trio.
    const transport = new Set([
      "accept",
      "accept-encoding",
      "connection",
      "content-length",
      "host",
      "transfer-encoding",
      "user-agent",
    ]);
    const forwarded = new Set(Object.keys(headers).filter((name) => !transport.has(name)));
    expect(forwarded).toEqual(new Set(["authorization", "content-type", "idempotency-key"]));
    const read = await fetch(fixture.origin + "/included/v1/capacity", {
      headers: { authorization: "Bearer " + fixture.principal.token },
    });
    expect(read.status).toBe(200);
    const readHeaders = fixture.state.calls[1]?.headers ?? {};
    expect(readHeaders["authorization"]).toBe("Bearer " + fixture.upstreamToken);
    expect("content-type" in readHeaders).toBe(false);
    expect("idempotency-key" in readHeaders).toBe(false);
  } finally {
    await fixture.stop();
  }
});

test("the upstream fetch carries the 100 s timeout and dies with the client", async () => {
  const fixture = createFixture();
  try {
    // The 100 s budget is not waitable inside the default suite, so pin the
    // constant and prove the signal is live by aborting the client mid-flight.
    const source = readFileSync(join(import.meta.dir, "../src/server/included-relay.ts"), "utf8");
    expect(source.includes("AbortSignal.timeout(100000)")).toBe(true);
    fixture.state.hang = true;
    const abort = new AbortController();
    const pending = fetch(fixture.origin + "/included/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + fixture.principal.token,
      },
      body: JSON.stringify({ model: "test-model" }),
      signal: abort.signal,
    }).catch((): null => null);
    await Bun.sleep(200);
    abort.abort();
    expect(await pending).toBeNull();
    for (let i = 0; i < 50 && !fixture.state.upstreamAborted; i++) {
      await Bun.sleep(100);
    }
    expect(fixture.state.upstreamAborted).toBe(true);
  } finally {
    await fixture.stop();
  }
}, 15000);
