// Part of #367 — remote node probes must bound and release response bodies.
// Hermetic: kubeconfig points at loopback, but global fetch is a queued stub.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import { router } from "../src/router.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const CHUNK_BYTES = 64 * 1024;
const MODELS_CAP_EXCEEDING_BYTES = 9 * 1024 * 1024;
const PROBE_TEXT_BYTES = 4 * 1024 * 1024;
const PROBE_JSON_BYTES = 2 * 1024 * 1024;

interface StreamedBody {
  response: Response;
  cancelled: () => boolean;
  drained: () => boolean;
}

/** Stream `chunks` as a response body, recording whether it was cancelled or fully read. */
function streamedBody(chunks: readonly Uint8Array[], status = 200): StreamedBody {
  const state = { cancelled: false, drained: false };
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller): void {
      const chunk = chunks[index];
      if (chunk === undefined) {
        state.drained = true;
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(chunk);
    },
    cancel(): void {
      state.cancelled = true;
    },
  });
  return {
    response: new Response(body, { status }),
    cancelled: (): boolean => state.cancelled,
    drained: (): boolean => state.drained,
  };
}

/** Split a payload into chunks of at most `chunkBytes`. */
function chunksOf(payload: string, chunkBytes: number): Uint8Array[] {
  const bytes = new TextEncoder().encode(payload);
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    const end = Math.min(offset + chunkBytes, bytes.byteLength);
    chunks.push(bytes.subarray(offset, end));
    offset = end;
  }
  return chunks;
}

function paddedJsonPayload(head: string, totalBytes: number): string {
  const tail = '"}';
  const fixedBytes = new TextEncoder().encode(head + tail).byteLength;
  const padBytes = totalBytes - fixedBytes;
  if (padBytes < 0) throw new Error("padded payload head exceeds the requested size");
  return `${head}${"x".repeat(padBytes)}${tail}`;
}

function requestUrl(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return String(input);
}

function installFetchQueue(responses: readonly Response[]): string[] {
  const calls: string[] = [];
  let index = 0;
  const stub = (input: unknown): Promise<Response> => {
    calls.push(requestUrl(input));
    const response = responses[index];
    index += 1;
    if (response === undefined) return Promise.reject(new Error("unexpected fetch call"));
    return Promise.resolve(response);
  };
  globalThis.fetch = stub as unknown as typeof globalThis.fetch;
  return calls;
}

let tmp = "";
let originalEnv: NodeJS.ProcessEnv | null = null;
const originalFetch = globalThis.fetch;

beforeAll(() => {
  originalEnv = { ...process.env };
  tmp = mkdtempSync(join(tmpdir(), "llamactl-router-probe-body-release-"));
  const devStorage = join(tmp, "devstorage");
  mkdirSync(devStorage, { recursive: true });
  process.env["DEV_STORAGE"] = devStorage;

  const kubeconfig = {
    apiVersion: "llamactl/v1",
    kind: "Config",
    currentContext: "default",
    contexts: [{ name: "default", cluster: "home", user: "me", defaultNode: "peer" }],
    clusters: [
      {
        name: "home",
        nodes: [{ name: "peer", endpoint: "http://127.0.0.1:9" }],
      },
    ],
    users: [{ name: "me", token: "t" }],
  };
  const configPath = join(tmp, "kubeconfig.yaml");
  writeFileSync(configPath, stringify(kubeconfig));
  process.env["LLAMACTL_CONFIG"] = configPath;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  if (originalEnv !== null) process.env = { ...originalEnv };
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

describe("nodeModels response body release", () => {
  test("cancels a non-ok models response body before rejecting", async () => {
    const body = streamedBody(chunksOf("busy", 4), 503);
    installFetchQueue([body.response]);

    // eslint-disable-next-line @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects matcher is typed as void.
    await expect(router.createCaller({}).nodeModels({ name: "peer" })).rejects.toThrow(
      "remote /v1/models 503",
    );
    expect(body.cancelled()).toBe(true);
  });

  test("rejects and cancels a models JSON body over 8 MiB without draining it", async () => {
    const payload = paddedJsonPayload(
      '{"object":"list","data":[],"pad":"',
      MODELS_CAP_EXCEEDING_BYTES,
    );
    expect(new TextEncoder().encode(payload).byteLength).toBe(MODELS_CAP_EXCEEDING_BYTES);
    const body = streamedBody(chunksOf(payload, CHUNK_BYTES));
    installFetchQueue([body.response]);

    // eslint-disable-next-line @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects matcher is typed as void.
    await expect(router.createCaller({}).nodeModels({ name: "peer" })).rejects.toThrow(
      `remote /v1/models body unreadable: over ${String(8 * 1024 * 1024)} bytes or not JSON`,
    );
    expect(body.drained()).toBe(false);
    expect(body.cancelled()).toBe(true);
  });
});

describe("nodeTest response body release", () => {
  test("bounds a non-ok probe text body and cancels the unread remainder", async () => {
    const payload = `denied${"x".repeat(PROBE_TEXT_BYTES - "denied".length)}`;
    const body = streamedBody(chunksOf(payload, CHUNK_BYTES), 500);
    installFetchQueue([body.response]);

    const result = await router.createCaller({}).nodeTest({ name: "peer" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected the probe to fail");
    expect(result.error.startsWith("probe HTTP 500: denied")).toBe(true);
    expect(body.drained()).toBe(false);
    expect(body.cancelled()).toBe(true);
  });

  test("rejects and cancels a probe JSON envelope over 1 MiB without draining it", async () => {
    const payload = paddedJsonPayload(
      '{"result":{"data":{"nodeName":"peer"}},"pad":"',
      PROBE_JSON_BYTES,
    );
    expect(new TextEncoder().encode(payload).byteLength).toBe(PROBE_JSON_BYTES);
    const body = streamedBody(chunksOf(payload, CHUNK_BYTES));
    installFetchQueue([body.response]);

    const result = await router.createCaller({}).nodeTest({ name: "peer" });
    expect(result).toEqual({
      ok: false,
      error: `probe response unreadable: over ${String(1024 * 1024)} bytes or not JSON`,
    });
    expect(body.drained()).toBe(false);
    expect(body.cancelled()).toBe(true);
  });
});

describe("node probe keeper behavior", () => {
  test("keeps small models responses and the declared opt-in working", async () => {
    const payload = '{"object":"list","data":[{"id":"m"}]}';
    const first = streamedBody(chunksOf(payload, CHUNK_BYTES));
    const second = streamedBody(chunksOf(payload, CHUNK_BYTES));
    const calls = installFetchQueue([first.response, second.response]);
    const caller = router.createCaller({});

    expect(await caller.nodeModels({ name: "peer" })).toEqual({
      node: "peer",
      kind: "agent",
      models: [{ id: "m" }],
    });
    expect(await caller.nodeModels({ name: "peer", include: ["declared"] })).toEqual({
      node: "peer",
      kind: "agent",
      models: [{ id: "m" }],
      declared: [],
      unavailable: [],
    });
    expect(calls).toEqual([
      "http://127.0.0.1:9/v1/models",
      "http://127.0.0.1:9/v1/models?include=declared",
    ]);
  });

  test("keeps a small probe facts envelope working", async () => {
    const body = streamedBody(chunksOf('{"result":{"data":{"nodeName":"peer"}}}', CHUNK_BYTES));
    installFetchQueue([body.response]);

    const result = await router.createCaller({}).nodeTest({ name: "peer" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the probe to succeed");
    expect((result.facts as unknown as Record<string, unknown>)["nodeName"]).toBe("peer");
  });

  test("keeps short probe error bodies and slices long ones to 200 chars", async () => {
    const denied = streamedBody(chunksOf("denied", CHUNK_BYTES), 500);
    const longPayload = "y".repeat(300);
    const long = streamedBody(chunksOf(longPayload, CHUNK_BYTES), 500);
    installFetchQueue([denied.response, long.response]);
    const caller = router.createCaller({});

    expect(await caller.nodeTest({ name: "peer" })).toEqual({
      ok: false,
      error: "probe HTTP 500: denied",
    });
    expect(await caller.nodeTest({ name: "peer" })).toEqual({
      ok: false,
      error: `probe HTTP 500: ${"y".repeat(200)}`,
    });
  });
});
