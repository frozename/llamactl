// Part of #367
import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";

import type { ResolvedEnv } from "../src/types.js";

import { resolveEnv } from "../src/env.js";
import { tryAdoptExistingServer } from "../src/server.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

const CAP = 1024 * 1024;
const CHUNK = 64 * 1024;

const KEY = { name: "granite-judge" };
const REL = "granite-4.1-3b-GGUF/granite-4.1-3b-Q8_0.gguf";
const EXTRA_ARGS = ["--alias", "granite-mini-3b"];
const HOST = "127.0.0.1";
const PORT = 8086;
const ENDPOINT_URL = "http://127.0.0.1:8086";
const MODELS_JSON_PREFIX = '{"data":[{"id":"granite-mini-3b"}],"pad":"';
const MODELS_JSON_SUFFIX = '"}';

type ChunkIterator = Iterator<Uint8Array, void, unknown> | AsyncIterator<Uint8Array, void, unknown>;
type TrackedBodySource = readonly Uint8Array[] | ChunkIterator;

function isChunkIterator(source: TrackedBodySource): source is ChunkIterator {
  return typeof (source as ChunkIterator).next === "function";
}

function trackedBody(source: TrackedBodySource): {
  stream: ReadableStream<Uint8Array>;
  state: { pulledBytes: number; cancelled: boolean };
} {
  const state = { pulledBytes: 0, cancelled: false };
  const iterator: ChunkIterator = isChunkIterator(source) ? source : source[Symbol.iterator]();
  const pull = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    const next = await iterator.next();
    if (next.done === true) {
      controller.close();
      return;
    }
    state.pulledBytes += next.value.byteLength;
    controller.enqueue(next.value);
  };
  const cancel = (): void => {
    state.cancelled = true;
  };
  const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
  return { stream, state };
}

function utf8Chunks(text: string): Uint8Array[] {
  return [new TextEncoder().encode(text)];
}

function* paddedJsonChunks(
  prefix: string,
  totalBytes: number,
  suffix: string,
): Generator<Uint8Array, void, unknown> {
  const encoder = new TextEncoder();
  const paddingLength =
    totalBytes - encoder.encode(prefix).byteLength - encoder.encode(suffix).byteLength;
  const bytes = encoder.encode(`${prefix}${"x".repeat(paddingLength)}${suffix}`);
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    yield bytes.subarray(offset, offset + CHUNK);
  }
}

describe("tryAdoptExistingServer probe body bounds", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let resolved: ResolvedEnv;
  let originalFetch: typeof fetch;
  let tracked: ReturnType<typeof trackedBody> | undefined;
  let responseStatus: number;
  let responseHeaders: Record<string, string>;

  beforeEach(() => {
    temp = makeTempRuntime();
    resolved = resolveEnv(envForTemp(temp));
    tracked = undefined;
    responseStatus = 200;
    responseHeaders = {};
    originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      if (tracked === undefined) {
        return Promise.reject(new Error("test did not install a tracked response body"));
      }
      return Promise.resolve(
        new Response(tracked.stream, { status: responseStatus, headers: responseHeaders }),
      );
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    temp.cleanup();
  });

  function installProbeResponse(
    body: ReturnType<typeof trackedBody>,
    status: number,
    headers: Record<string, string> = {},
  ): void {
    tracked = body;
    responseStatus = status;
    responseHeaders = headers;
  }

  async function attemptAdoption(): Promise<{
    pid: Awaited<ReturnType<typeof tryAdoptExistingServer>>;
    findListenerPid: Mock<(host: string, port: number) => Promise<number | null>>;
  }> {
    const listenerPidSource = {
      findListenerPid: (_host: string, _port: number): Promise<number | null> =>
        Promise.resolve(null),
    };
    const findListenerPid = spyOn(listenerPidSource, "findListenerPid");
    const pid = await tryAdoptExistingServer({
      resolved,
      key: KEY,
      endpointUrl: ENDPOINT_URL,
      host: HOST,
      port: PORT,
      rel: REL,
      extraArgs: EXTRA_ARGS,
      binary: "/bin/llama-server",
      deps: {
        findListenerPid,
        readProcessCommand: () => null,
      },
    });
    return { pid, findListenerPid };
  }

  test("streamed over-cap model-list bodies are bounded and cancelled before adoption", async () => {
    const body = trackedBody(paddedJsonChunks(MODELS_JSON_PREFIX, 4 * CAP, MODELS_JSON_SUFFIX));
    installProbeResponse(body, 200);

    const { pid, findListenerPid } = await attemptAdoption();

    expect(pid).toBeNull();
    expect(findListenerPid.mock.calls.length).toBe(0);
    expect(body.state.cancelled).toBe(true);
    expect(body.state.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
  });

  test("over-cap content-length rejects the model-list body before any pull", async () => {
    const body = trackedBody(paddedJsonChunks(MODELS_JSON_PREFIX, CAP + 1, MODELS_JSON_SUFFIX));
    installProbeResponse(body, 200, { "content-length": String(CAP + 1) });

    const { pid, findListenerPid } = await attemptAdoption();

    expect(pid).toBeNull();
    expect(findListenerPid.mock.calls.length).toBe(0);
    expect(body.state.pulledBytes).toBe(0);
    expect(body.state.cancelled).toBe(true);
  });

  test("non-ok model-list responses cancel the unread body", async () => {
    const body = trackedBody(utf8Chunks('{"data":[{"id":"granite-mini-3b"}]}'));
    installProbeResponse(body, 503);

    const { pid, findListenerPid } = await attemptAdoption();

    expect(pid).toBeNull();
    expect(findListenerPid.mock.calls.length).toBe(0);
    expect(body.state.cancelled).toBe(true);
  });

  test("guard: an under-cap model-list body still reaches listener adoption", async () => {
    const body = trackedBody(utf8Chunks('{"data":[{"id":"granite-mini-3b"}]}'));
    installProbeResponse(body, 200);

    const { findListenerPid } = await attemptAdoption();

    expect(findListenerPid.mock.calls.length).toBe(1);
  });
});
