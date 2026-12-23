/**
 * Part of #367 — oMLX native load and unload error replies must release the
 * bodies they never read. These fixtures stream exact bytes through injected
 * fetches so each typed control outcome also proves the unread body was
 * cancelled.
 */
import { describe, expect, test } from "bun:test";

import * as engineClient from "../../src/residency/engine-client.js";

const CHUNK = 64 * 1024;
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

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

type BodySource = {
  stream: ReadableStream<Uint8Array>;
  readonly cancelled: boolean;
};

function makeBodySource(bytes: Uint8Array): BodySource {
  const state = { cancelled: false };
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
    endpoint: { host: "127.0.0.1", port: 1 },
    hostedRel: REL,
    activityObservable: true,
    fetch,
  });
}

function modelEntry(loaded: boolean): StatusFixtureModel {
  return { id: ID, loaded, is_loading: false, engineType: "batched" };
}

function modelsStatusResponse(loaded: boolean): Response {
  return jsonResponse(JSON.stringify(statusFixtureV1([modelEntry(loaded)])));
}

function idleActivityResponse(): Response {
  return jsonResponse(JSON.stringify(activityFixtureV1({ active: 0, waiting: 0 })));
}

function errorBodySource(): BodySource {
  return makeBodySource(utf8Bytes(JSON.stringify({ detail: "x" })));
}

describe("#367 oMLX native load error body release", () => {
  test.each([
    [507, { kind: "failed", reason: "InsufficientMemory", httpStatus: 507 }],
    [409, { kind: "failed", reason: "Conflict", httpStatus: 409 }],
    [404, { kind: "failed", reason: "ModelNotListed", httpStatus: 404 }],
    [401, { kind: "failed", reason: "Unauthorized", httpStatus: 401 }],
    [500, { kind: "ambiguous", reason: "HttpError", reservation: "uncertain", httpStatus: 500 }],
  ] as const)("load HTTP %i cancels its unread error body", async (httpStatus, expected) => {
    const source = errorBodySource();
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => modelsStatusResponse(false),
        activity: idleActivityResponse,
        load: () => streamedJsonResponse(source, httpStatus),
      }),
    );

    expect(await client.load()).toStrictEqual(expected);
    expect(source.cancelled).toBe(true);
  });
});

describe("#367 oMLX native unload error body release", () => {
  test.each([
    [404, { kind: "failed", reason: "ModelNotListed", reservation: "held", httpStatus: 404 }],
    [403, { kind: "failed", reason: "Unauthorized", reservation: "held", httpStatus: 403 }],
    [502, { kind: "ambiguous", reason: "HttpError", reservation: "uncertain", httpStatus: 502 }],
  ] as const)("unload HTTP %i cancels its unread error body", async (httpStatus, expected) => {
    const source = errorBodySource();
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => modelsStatusResponse(true),
        activity: idleActivityResponse,
        unload: () => streamedJsonResponse(source, httpStatus),
      }),
    );

    expect(await client.unload()).toStrictEqual(expected);
    expect(source.cancelled).toBe(true);
  });

  test("unload HTTP 400 cancels before the confirming status probe", async () => {
    const source = errorBodySource();
    let loaded = true;
    let unloadPosts = 0;
    let cancelledAtConfirm: boolean | undefined;
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => {
          if (unloadPosts > 0 && cancelledAtConfirm === undefined) {
            cancelledAtConfirm = source.cancelled;
          }
          return modelsStatusResponse(loaded);
        },
        activity: idleActivityResponse,
        unload: () => {
          unloadPosts += 1;
          loaded = false;
          return streamedJsonResponse(source, 400);
        },
      }),
    );

    expect(await client.unload()).toStrictEqual({
      kind: "already-unloaded",
      modelId: ID,
      reservation: "released",
    });
    expect(cancelledAtConfirm).toBe(true);
    expect(source.cancelled).toBe(true);
  });
});

describe("#367 oMLX native error body release guards", () => {
  test("GUARD: load HTTP 202 is still cancelled and unconfirmed", async () => {
    const source = errorBodySource();
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => modelsStatusResponse(false),
        activity: idleActivityResponse,
        load: () => streamedJsonResponse(source, 202),
      }),
    );

    expect(await client.load()).toStrictEqual({
      kind: "ambiguous",
      reason: "LoadUnconfirmed",
      reservation: "uncertain",
    });
    expect(source.cancelled).toBe(true);
  });

  test("GUARD: a 200 load receipt is read before confirmation", async () => {
    let loaded = false;
    const source = makeBodySource(utf8Bytes(JSON.stringify({ status: "ok", model_id: ID })));
    const client = nativeClient(
      fakeOmlxFetch({
        modelsStatus: () => modelsStatusResponse(loaded),
        activity: idleActivityResponse,
        load: () => {
          loaded = true;
          return streamedJsonResponse(source, 200);
        },
      }),
    );

    expect(await client.load()).toStrictEqual({ kind: "loaded", modelId: ID });
    expect(source.cancelled).toBe(false);
  });
});
