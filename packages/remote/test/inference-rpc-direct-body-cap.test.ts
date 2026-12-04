// Part of #367
import type { ClusterNode } from "@llamactl/core/config/schema";

import { describe, expect, test } from "bun:test";

import type { PinnedFetch } from "../src/client/links.js";

import * as client from "../src/inference/client.js";
import {
  createDirectInferenceRpcClient,
  InferenceRpcCredentialRefusedError,
  InferenceRpcRouteMissingError,
} from "../src/inference/client.js";

const SUCCESS_BODY = JSON.stringify({ result: { data: { outcome: "not-advertised" } } });
const V1_0 = { major: 1, minor: 0 };
const NEGOTIATE = { versions: [V1_0], requiredFeatures: [] };
const NODE = { name: "w", endpoint: "https://w.invalid:7843" } as ClusterNode;
const encoder = new TextEncoder();

interface StreamState {
  pulls: number;
  cancelled: boolean;
}

function rpcClient(fetch: PinnedFetch): ReturnType<typeof createDirectInferenceRpcClient> {
  return createDirectInferenceRpcClient({
    node: NODE,
    serviceCredential: "x",
    callTimeoutMs: 5000,
    fetch,
  });
}

function fetchOnce(body: string, init: ResponseInit): PinnedFetch {
  return () => Promise.resolve(new Response(body, init));
}

async function negotiateFailure(fetch: PinnedFetch): Promise<unknown> {
  try {
    await rpcClient(fetch).negotiate(NEGOTIATE);
  } catch (err) {
    return err;
  }
  return undefined;
}

function paddedSuccessStream(state: StreamState): ReadableStream<Uint8Array> {
  const padding = new Uint8Array(1024 * 1024).fill(0x20);
  const json = encoder.encode(SUCCESS_BODY);
  let paddedChunks = 0;
  let jsonSent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller): void {
      state.pulls += 1;
      if (paddedChunks < 17) {
        paddedChunks += 1;
        controller.enqueue(padding);
        return;
      }
      if (!jsonSent) {
        jsonSent = true;
        controller.enqueue(json);
        controller.close();
      }
    },
    cancel(): void {
      state.cancelled = true;
    },
  });
}

function tinySuccessStream(state: StreamState): ReadableStream<Uint8Array> {
  const json = encoder.encode(SUCCESS_BODY);
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller): void {
      state.pulls += 1;
      if (!sent) {
        sent = true;
        controller.enqueue(json);
        controller.close();
      }
    },
    cancel(): void {
      state.cancelled = true;
    },
  });
}

describe("direct worker RPC unary reply body caps", () => {
  test("rejects a streamed negotiate reply over the cap and cancels the body", async () => {
    const state: StreamState = { pulls: 0, cancelled: false };
    const failure = await negotiateFailure(() =>
      Promise.resolve(new Response(paddedSuccessStream(state), { status: 200 })),
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/exceeds the 16777216-byte cap/);
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThanOrEqual(17);
  });

  test("rejects a declared over-cap negotiate reply without reading the body", async () => {
    const state: StreamState = { pulls: 0, cancelled: false };
    const failure = await negotiateFailure(() =>
      Promise.resolve(
        new Response(tinySuccessStream(state), {
          status: 200,
          headers: { "content-length": String(17 * 1024 * 1024) },
        }),
      ),
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/exceeds the 16777216-byte cap/);
    expect(state.cancelled).toBe(true);
  });

  test("bounds an oversized negotiate error body in the failure message", async () => {
    const body = JSON.stringify({ error: { message: "x".repeat(1024 * 1024) } });
    const failure = await negotiateFailure(fetchOnce(body, { status: 500 }));

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message.startsWith("worker RPC negotiate failed: HTTP 500")).toBe(
      true,
    );
    expect((failure as Error).message.length).toBeLessThan(1024);
  });

  test("exports the unary reply and error body caps", () => {
    const maxReplyBytes =
      "INFERENCE_RPC_MAX_REPLY_BYTES" in client ? client.INFERENCE_RPC_MAX_REPLY_BYTES : undefined;
    const maxErrorBodyBytes =
      "INFERENCE_RPC_MAX_ERROR_BODY_BYTES" in client
        ? client.INFERENCE_RPC_MAX_ERROR_BODY_BYTES
        : undefined;

    expect(maxReplyBytes).toBe(16 * 1024 * 1024);
    expect(maxErrorBodyBytes).toBe(64 * 1024);
  });

  test("keeps a small negotiate error message intact", async () => {
    const failure = await negotiateFailure(
      fetchOnce(JSON.stringify({ error: { message: "boom" } }), { status: 500 }),
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("worker RPC negotiate failed: HTTP 500 boom");
  });

  test("keeps a credential refusal typed", async () => {
    const failure = await negotiateFailure(
      fetchOnce(JSON.stringify({ error: { message: "denied" } }), { status: 401 }),
    );

    expect(failure).toBeInstanceOf(InferenceRpcCredentialRefusedError);
  });

  test("keeps a missing worker RPC route typed", async () => {
    const failure = await negotiateFailure(
      fetchOnce(
        JSON.stringify({ error: { data: { code: "NOT_FOUND" }, message: "No procedure" } }),
        { status: 404 },
      ),
    );

    expect(failure).toBeInstanceOf(InferenceRpcRouteMissingError);
  });

  test("accepts an under-cap negotiate reply", async () => {
    const result = await rpcClient(fetchOnce(SUCCESS_BODY, { status: 200 })).negotiate(NEGOTIATE);

    expect(result).toEqual({ outcome: "not-advertised" });
  });
});
