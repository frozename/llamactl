/**
 * #367 — oMLX native control-plane replies are small JSON payloads. These
 * fixtures stream exact bytes through injected fetches so an over-cap body
 * proves both the control outcome and cancellation of the unread tail.
 */
import { describe, expect, test } from "bun:test";

import * as engineClient from "../../src/residency/engine-client.js";
import { probeOmlxNativeCapability } from "../../src/residency/omlx-capability.js";

const CAP = 2 * 1024 * 1024;
const CHUNK = 64 * 1024;
const ENDPOINT = { host: "127.0.0.1", port: 1 };
const REL = "mlx-community/Qwen3-8B-MLX-4bit";
const ID = "Qwen3-8B-MLX-4bit";

type StatusFixtureModel = {
  id: string;
  loaded: boolean;
  is_loading: boolean;
  engineType?: string;
};

// Mirrors GET /v1/models/status (list_models_status) at OMLX_REVISION feec0a0e.
function statusFixtureV1(models: StatusFixtureModel[]): Record<string, unknown> {
  return {
    final_ceiling: 34359738368,
    current_model_memory: 0,
    model_count: models.length,
    loaded_count: models.filter((m) => m.loaded).length,
    load_seconds_per_gb_estimate: null,
    load_time_observations: 0,
    models: models.map((m) => {
      const base: Record<string, unknown> = {
        id: m.id,
        model_path: `/models/${m.id}`,
        loaded: m.loaded,
        is_loading: m.is_loading,
        loading_started_at: null,
        estimated_size: 5000000000,
        resident_estimated_size: 5000000000,
        distributed: false,
        actual_size: m.loaded ? 4800000000 : null,
        pinned: false,
        model_type: "llm",
        config_model_type: "qwen3",
        model_context_length: 40960,
        is_helper: false,
        source_type: "local",
        max_context_window: 40960,
        max_tokens: 32768,
        is_favorite: false,
        is_hidden: false,
      };
      if (m.engineType !== undefined) {
        base["engine_type"] = m.engineType;
      }
      return base;
    }),
  };
}

type ActivityCounts = { active: number; waiting: number };

// Mirrors GET /api/status (engine_pool.get_status) at OMLX_REVISION feec0a0e.
function activityFixtureV1(activity: ActivityCounts): Record<string, unknown> {
  return {
    status: "ok",
    version: "0.0.0",
    uptime_seconds: 1,
    models_discovered: 1,
    models_loaded: 0,
    models_loading: 0,
    default_model: null,
    loaded_models: [],
    total_requests: 0,
    active_requests: activity.active,
    waiting_requests: activity.waiting,
    model_memory_used: 0,
    model_memory_max: 0,
  };
}

function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function paddedJson(body: Record<string, unknown>, totalBytes: number): string {
  const emptyPadding = JSON.stringify({ ...body, padding: "" });
  const emptyBytes = utf8Bytes(emptyPadding).byteLength;
  const paddingBytes = totalBytes - emptyBytes;
  if (paddingBytes < 0) {
    throw new Error("oMLX body fixture is smaller than its JSON envelope");
  }
  return JSON.stringify({ ...body, padding: "x".repeat(paddingBytes) });
}

function paddedJsonBytes(body: Record<string, unknown>, totalBytes: number): Uint8Array {
  const bytes = utf8Bytes(paddedJson(body, totalBytes));
  if (bytes.byteLength !== totalBytes) {
    throw new Error("oMLX body fixture length mismatch");
  }
  return bytes;
}

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

type BodySource = {
  stream: ReadableStream<Uint8Array>;
  readonly pulledBytes: number;
  readonly cancelled: boolean;
};

function makeBodySource(bytes: Uint8Array): BodySource {
  const state = { pulledBytes: 0, cancelled: false };
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + CHUNK, bytes.byteLength);
        controller.enqueue(bytes.subarray(offset, end));
        state.pulledBytes += end - offset;
        offset = end;
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get pulledBytes(): number {
      return state.pulledBytes;
    },
    get cancelled(): boolean {
      return state.cancelled;
    },
  };
}

function streamedJsonResponse(source: BodySource, status = 200): Response {
  return new Response(source.stream, {
    status,
    headers: { "content-type": "application/json" },
  });
}

type ErroringSource = {
  stream: ReadableStream<Uint8Array>;
  readonly pulls: number;
};

// A 200 body that delivers a partial JSON chunk, then fails the stream the way a
// connection reset (or the request timeout aborting the body) does mid-read.
function makeErroringSource(partial: string): ErroringSource {
  const state = { pulls: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        state.pulls += 1;
        if (state.pulls === 1) {
          controller.enqueue(utf8Bytes(partial));
          return;
        }
        controller.error(new Error("socket reset"));
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get pulls(): number {
      return state.pulls;
    },
  };
}

function erroringJsonResponse(source: ErroringSource): Response {
  return new Response(source.stream, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function requestUrl(input: unknown): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

function requestMethod(input: unknown, init: RequestInit | undefined): string {
  return init?.method ?? (input instanceof Request ? input.method : "GET");
}

type FetchImplementation = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
) => Promise<Response>;

function asFetch(impl: FetchImplementation): typeof globalThis.fetch {
  return impl as unknown as typeof globalThis.fetch;
}

type FakeRoutes = {
  modelsStatus: () => Response;
  activity?: () => Response;
  load?: () => Response;
  unload?: () => Response;
};

function fakeOmlxFetch(routes: FakeRoutes): typeof globalThis.fetch {
  return asFetch((input, init) => {
    const url = requestUrl(input);
    const method = requestMethod(input, init);
    if (method === "GET" && url.pathname === "/v1/models/status") {
      return Promise.resolve(routes.modelsStatus());
    }
    if (method === "GET" && url.pathname === "/api/status" && routes.activity !== undefined) {
      return Promise.resolve(routes.activity());
    }
    if (
      method === "POST" &&
      url.pathname === `/v1/models/${ID}/load` &&
      routes.load !== undefined
    ) {
      return Promise.resolve(routes.load());
    }
    if (
      method === "POST" &&
      url.pathname === `/v1/models/${ID}/unload` &&
      routes.unload !== undefined
    ) {
      return Promise.resolve(routes.unload());
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  });
}

function nativeClient(fetch: typeof globalThis.fetch): engineClient.OmlxNativeClient {
  return engineClient.createOmlxNativeClient({
    endpoint: ENDPOINT,
    hostedRel: REL,
    activityObservable: true,
    fetch,
  });
}

function modelEntry(loaded: boolean): StatusFixtureModel {
  return { id: ID, loaded, is_loading: false, engineType: "batched" };
}

function modelsStatusBody(loaded: boolean, totalBytes?: number): string {
  const fixture = statusFixtureV1([modelEntry(loaded)]);
  return totalBytes === undefined ? JSON.stringify(fixture) : paddedJson(fixture, totalBytes);
}

describe("#367 oMLX native control body cap", () => {
  test("exports OMLX_CONTROL_MAX_BODY_BYTES as two MiB", () => {
    const mod = engineClient as unknown as Record<string, unknown>;
    expect(mod["OMLX_CONTROL_MAX_BODY_BYTES"]).toBe(2097152);
  });

  test("models-status body over the cap is malformed", async () => {
    const body = modelsStatusBody(false, CAP + 1);
    expect(utf8Bytes(body).byteLength).toBe(CAP + 1);
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => jsonResponse(body),
      }),
    );

    expect(await client.status()).toStrictEqual({ state: "failed", reason: "MalformedStatus" });
  });

  test("streamed models-status body stops at the cap and cancels the tail", async () => {
    const bytes = paddedJsonBytes(statusFixtureV1([modelEntry(false)]), 2 * CAP);
    expect(bytes.byteLength).toBe(2 * CAP);
    const source = makeBodySource(bytes);
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => streamedJsonResponse(source),
      }),
    );

    expect(await client.status()).toStrictEqual({ state: "failed", reason: "MalformedStatus" });
    expect(source.cancelled).toBe(true);
    expect(source.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
    expect(source.pulledBytes).toBeLessThan(2 * CAP);
  });

  test("activity body over the cap makes activity unknown", async () => {
    const activity = paddedJson(activityFixtureV1({ active: 1, waiting: 0 }), CAP + 1);
    expect(utf8Bytes(activity).byteLength).toBe(CAP + 1);
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => jsonResponse(modelsStatusBody(true)),
        activity: () => jsonResponse(activity),
      }),
    );

    expect(await client.status()).toStrictEqual({
      state: "ready",
      modelId: ID,
      actualSize: 4800000000,
      residentEstimatedSize: 5000000000,
      activity: "unknown",
    });
  });

  test("load receipt over the cap is ambiguous", async () => {
    let loaded = false;
    const receipt = paddedJson({ status: "ok", model_id: ID }, CAP + 1);
    expect(utf8Bytes(receipt).byteLength).toBe(CAP + 1);
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => jsonResponse(modelsStatusBody(loaded)),
        activity: () => jsonResponse(JSON.stringify(activityFixtureV1({ active: 0, waiting: 0 }))),
        load: () => {
          loaded = true;
          return jsonResponse(receipt);
        },
      }),
    );

    expect(await client.load()).toStrictEqual({
      kind: "ambiguous",
      reason: "MalformedResponse",
      reservation: "uncertain",
    });
  });

  test("unload receipt over the cap is ambiguous", async () => {
    let loaded = true;
    const receipt = paddedJson({ status: "ok", model_id: ID }, CAP + 1);
    expect(utf8Bytes(receipt).byteLength).toBe(CAP + 1);
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => jsonResponse(modelsStatusBody(loaded)),
        activity: () => jsonResponse(JSON.stringify(activityFixtureV1({ active: 0, waiting: 0 }))),
        unload: () => {
          loaded = false;
          return jsonResponse(receipt);
        },
      }),
    );

    expect(await client.unload()).toStrictEqual({
      kind: "ambiguous",
      reason: "MalformedResponse",
      reservation: "uncertain",
    });
  });

  test("status HTTP error releases its body", async () => {
    const source = makeBodySource(utf8Bytes(JSON.stringify({ detail: "status unavailable" })));
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => streamedJsonResponse(source, 503),
      }),
    );

    expect(await client.status()).toStrictEqual({
      state: "failed",
      reason: "StatusHttpError",
      httpStatus: 503,
    });
    expect(source.cancelled).toBe(true);
  });

  test("activity HTTP error releases its body", async () => {
    const source = makeBodySource(utf8Bytes(JSON.stringify({ detail: "activity unavailable" })));
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => jsonResponse(modelsStatusBody(true)),
        activity: () => streamedJsonResponse(source, 500),
      }),
    );

    expect(await client.status()).toStrictEqual({
      state: "ready",
      modelId: ID,
      actualSize: 4800000000,
      residentEstimatedSize: 5000000000,
      activity: "unknown",
    });
    expect(source.cancelled).toBe(true);
  });

  test("capability probe body over the cap is malformed", async () => {
    const body = paddedJson({ models: [] }, CAP + 1);
    expect(utf8Bytes(body).byteLength).toBe(CAP + 1);

    const capability = await probeOmlxNativeCapability({
      endpoint: ENDPOINT,
      fetch: fakeOmlxFetch({
        modelsStatus: () => jsonResponse(body),
      }),
    });

    expect(capability).toStrictEqual({
      mode: "unknown",
      reason: "MalformedResponse",
      httpStatus: null,
    });
  });

  test("GUARD: a models-status body exactly at the cap still parses", async () => {
    const body = modelsStatusBody(false, CAP);
    expect(utf8Bytes(body).byteLength).toBe(CAP);
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => jsonResponse(body),
      }),
    );

    const status: unknown = await client.status();
    expect(status).toStrictEqual({
      state: "discovered",
      modelId: ID,
      engineType: "batched",
    });
  });

  test("GUARD: a probe body exactly at the cap still resolves native", async () => {
    const body = paddedJson({ models: [] }, CAP);
    expect(utf8Bytes(body).byteLength).toBe(CAP);

    const capability = await probeOmlxNativeCapability({
      endpoint: ENDPOINT,
      fetch: fakeOmlxFetch({
        modelsStatus: () => jsonResponse(body),
      }),
    });

    expect(capability).toStrictEqual({ mode: "native", reason: null, httpStatus: 200 });
  });
});

describe("#367 oMLX native control body stream errors", () => {
  test("models-status body that errors mid-read is malformed", async () => {
    const source = makeErroringSource('{"models":[{"id":"');
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => erroringJsonResponse(source),
      }),
    );

    expect(await client.status()).toStrictEqual({ state: "failed", reason: "MalformedStatus" });
    expect(source.pulls).toBeGreaterThanOrEqual(2);
  });

  test("activity body that errors mid-read makes activity unknown", async () => {
    const source = makeErroringSource('{"status":"ok","active_requests":');
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => jsonResponse(modelsStatusBody(true)),
        activity: () => erroringJsonResponse(source),
      }),
    );

    expect(await client.status()).toStrictEqual({
      state: "ready",
      modelId: ID,
      actualSize: 4800000000,
      residentEstimatedSize: 5000000000,
      activity: "unknown",
    });
    expect(source.pulls).toBeGreaterThanOrEqual(2);
  });

  test("load receipt that errors mid-read is ambiguous", async () => {
    const source = makeErroringSource('{"status":"ok","model_');
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => jsonResponse(modelsStatusBody(false)),
        activity: () => jsonResponse(JSON.stringify(activityFixtureV1({ active: 0, waiting: 0 }))),
        load: () => erroringJsonResponse(source),
      }),
    );

    expect(await client.load()).toStrictEqual({
      kind: "ambiguous",
      reason: "MalformedResponse",
      reservation: "uncertain",
    });
    expect(source.pulls).toBeGreaterThanOrEqual(2);
  });

  test("unload receipt that errors mid-read is ambiguous", async () => {
    const source = makeErroringSource('{"status":"ok","model_');
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => jsonResponse(modelsStatusBody(true)),
        activity: () => jsonResponse(JSON.stringify(activityFixtureV1({ active: 0, waiting: 0 }))),
        unload: () => erroringJsonResponse(source),
      }),
    );

    expect(await client.unload()).toStrictEqual({
      kind: "ambiguous",
      reason: "MalformedResponse",
      reservation: "uncertain",
    });
    expect(source.pulls).toBeGreaterThanOrEqual(2);
  });

  test("capability probe body that errors mid-read is malformed", async () => {
    const source = makeErroringSource('{"models":[');

    const capability = await probeOmlxNativeCapability({
      endpoint: ENDPOINT,
      fetch: fakeOmlxFetch({
        modelsStatus: () => erroringJsonResponse(source),
      }),
    });

    expect(capability).toStrictEqual({
      mode: "unknown",
      reason: "MalformedResponse",
      httpStatus: null,
    });
    expect(source.pulls).toBeGreaterThanOrEqual(2);
  });
});

describe("#367 oMLX native models-status refusals release their body", () => {
  test.each([
    [401, { state: "failed", reason: "Unauthorized", httpStatus: 401 }],
    [403, { state: "failed", reason: "Unauthorized", httpStatus: 403 }],
    [404, { state: "failed", reason: "NativeStatusUnsupported", httpStatus: 404 }],
  ] as const)("models-status %i cancels its body", async (status, expected) => {
    const source = makeBodySource(utf8Bytes(JSON.stringify({ detail: "refused" })));
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => streamedJsonResponse(source, status),
      }),
    );

    expect(await client.status()).toStrictEqual(expected);
    expect(source.cancelled).toBe(true);
  });
});
