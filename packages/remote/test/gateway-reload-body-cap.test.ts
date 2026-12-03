// RED tests for #367: gateway reload responses must have bounded reads and
// must cancel unconsumed bodies instead of dropping or draining them.

import type { ClusterNode } from "@llamactl/core/config/schema";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import type { ModelRun } from "../src/workload/schema.js";

import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { reloadAllGatewayNodesOfKind } from "../src/workload/gateway-catalog/reload.js";
import { embersynthHandler } from "../src/workload/gateway-handlers/embersynth.js";
import { GATEWAY_RELOAD_ERROR_PREVIEW_MAX_BYTES } from "../src/workload/gateway-handlers/reload-reply.js";
import { siriusHandler } from "../src/workload/gateway-handlers/sirius.js";

const LARGE_BODY_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 1024;
// The intended preview cap, as a literal so that raising the exported
// constant fails the pin test below instead of loosening every bound.
const INTENDED_PREVIEW_MAX_BYTES = 4096;
// The reader may overshoot the cap by the last chunk it read, and the stream
// may have queued one more chunk ahead of the reader (highWaterMark 1).
const MAX_PULLED_BYTES = INTENDED_PREVIEW_MAX_BYTES + 2 * CHUNK_BYTES;
// Odd-sized prefix chunks split two-byte UTF-8 sequences across reads.
const PREFIX_CHUNK_BYTES = 3;

interface CountingBody {
  stream: ReadableStream<Uint8Array>;
  readonly pulled: number;
  readonly cancelled: boolean;
}

interface RecordedCall {
  url: string;
  init?: RequestInit;
}

let runtimeDir = "";
const originalEnv = { ...process.env };
let originalFetch: typeof globalThis.fetch;
let calls: RecordedCall[] = [];

function countingBody(totalBytes: number, firstChunk?: Uint8Array): CountingBody {
  let pulled = 0;
  let cancelled = false;
  let closed = false;
  const prefix = firstChunk === undefined ? new Uint8Array(0) : new Uint8Array(firstChunk);
  let prefixOffset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller): void {
      if (cancelled || closed) return;
      if (prefixOffset < prefix.byteLength) {
        const piece = prefix.slice(prefixOffset, prefixOffset + PREFIX_CHUNK_BYTES);
        prefixOffset += piece.byteLength;
        controller.enqueue(piece);
        pulled += piece.byteLength;
      } else if (pulled < totalBytes) {
        const size = Math.min(CHUNK_BYTES, totalBytes - pulled);
        controller.enqueue(new Uint8Array(size).fill(0x78));
        pulled += size;
      }
      if (pulled >= totalBytes) {
        closed = true;
        controller.close();
      }
    },
    cancel(): void {
      cancelled = true;
    },
  });
  return {
    stream,
    get pulled(): number {
      return pulled;
    },
    get cancelled(): boolean {
      return cancelled;
    },
  };
}

function installFetch(response: () => Response): void {
  globalThis.fetch = ((input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, ...(init === undefined ? {} : { init }) });
    return Promise.resolve(response());
  }) as unknown as typeof globalThis.fetch;
}

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-gateway-body-cap-"));
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMACTL_CONFIG: join(runtimeDir, "kubeconfig"),
    LLAMACTL_SIRIUS_PROVIDERS: join(runtimeDir, "sirius-providers.yaml"),
    LLAMACTL_EMBERSYNTH_CONFIG: join(runtimeDir, "embersynth.yaml"),
  });
  originalFetch = globalThis.fetch;
  calls = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(runtimeDir, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
});

function gatewayManifest(node: string, target: string): ModelRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: { name: `register-${node}`, labels: {}, annotations: {} },
    spec: {
      node,
      enabled: true,
      gateway: true,
      target: { kind: "rel", value: target },
      extraArgs: [],
      workers: [],
      restartPolicy: "Always",
      allowExternalBind: false,
      timeoutSeconds: 60,
    },
  };
}

function gatewayNode(
  name: string,
  provider: "sirius" | "embersynth",
  baseUrl: string,
): ClusterNode {
  return {
    name,
    endpoint: "",
    kind: "gateway",
    cloud: { provider, baseUrl },
  };
}

function seedKubeconfig(nodes: ClusterNode[] = []): void {
  writeFileSync(
    join(runtimeDir, "kubeconfig"),
    stringifyYaml({
      apiVersion: "llamactl/v1",
      kind: "Config",
      currentContext: "default",
      contexts: [{ name: "default", cluster: "home", user: "me" }],
      clusters: [{ name: "home", nodes }],
      users: [{ name: "me", token: "fake-demo-token" }],
    }),
  );
}

function seedSiriusProviders(): void {
  writeFileSync(
    join(runtimeDir, "sirius-providers.yaml"),
    stringifyYaml({
      apiVersion: "llamactl/v1",
      kind: "SiriusProviderList",
      providers: [{ name: "openai", kind: "openai" }],
    }),
  );
}

function seedEmbersynthConfig(): void {
  writeFileSync(
    join(runtimeDir, "embersynth.yaml"),
    stringifyYaml({
      server: { host: "127.0.0.1", port: 7777 },
      nodes: [],
      profiles: [],
      syntheticModels: { "fusion-vision": "vision" },
    }),
  );
}

function getClient(): never {
  throw new Error("should not call getClient for a provider gateway path");
}

async function applySiriusGateway(): Promise<Awaited<ReturnType<typeof siriusHandler.apply>>> {
  return await siriusHandler.apply({
    manifest: gatewayManifest("sirius-primary", "openai/gpt-4o"),
    node: gatewayNode("sirius-primary", "sirius", "http://sirius.test:7000"),
    getClient,
  });
}

async function applyEmbersynthGateway(): Promise<
  Awaited<ReturnType<typeof embersynthHandler.apply>>
> {
  return await embersynthHandler.apply({
    manifest: gatewayManifest("embersynth-primary", "fusion-vision"),
    node: gatewayNode("embersynth-primary", "embersynth", "http://ember.test:7000"),
    getClient,
  });
}

function expectFailedPreview(
  result: Awaited<ReturnType<typeof siriusHandler.apply>>,
  reason: string,
): void {
  expect(result.statusSection.phase).toBe("Failed");
  expect(result.statusSection.conditions[0]?.reason).toBe(reason);
  const message = result.statusSection.conditions[0]?.message ?? "";
  expect(message).toContain(`: ${"x".repeat(500)}`);
  expect(message).not.toContain("x".repeat(501));
}

describe("gateway reload response body caps (#367)", () => {
  test("error preview cap stays at 4096 bytes", () => {
    expect(GATEWAY_RELOAD_ERROR_PREVIEW_MAX_BYTES).toBe(INTENDED_PREVIEW_MAX_BYTES);
  });

  test("sirius non-2xx reload reads a bounded preview and cancels the remainder", async () => {
    seedKubeconfig();
    seedSiriusProviders();
    const body = countingBody(LARGE_BODY_BYTES);
    installFetch(() => new Response(body.stream, { status: 502 }));

    const result = await applySiriusGateway();

    expectFailedPreview(result, "SiriusReloadFailed");
    expect(body.pulled).toBeLessThanOrEqual(MAX_PULLED_BYTES);
    expect(body.cancelled).toBe(true);
  });

  test("embersynth non-2xx reload reads a bounded preview and cancels the remainder", async () => {
    seedKubeconfig();
    seedEmbersynthConfig();
    const body = countingBody(LARGE_BODY_BYTES);
    installFetch(() => new Response(body.stream, { status: 502 }));

    const result = await applyEmbersynthGateway();

    expectFailedPreview(result, "EmbersynthReloadFailed");
    expect(body.pulled).toBeLessThanOrEqual(MAX_PULLED_BYTES);
    expect(body.cancelled).toBe(true);
  });

  test("sirius successful reload cancels the unread response body", async () => {
    seedKubeconfig();
    seedSiriusProviders();
    const body = countingBody(LARGE_BODY_BYTES);
    installFetch(() => new Response(body.stream, { status: 200 }));

    const result = await applySiriusGateway();

    expect(result.statusSection.phase).toBe("Running");
    expect(result.statusSection.conditions[0]?.reason).toBe("SiriusReloaded");
    expect(body.cancelled).toBe(true);
    expect(body.pulled).toBeLessThanOrEqual(MAX_PULLED_BYTES);
  });

  test("embersynth successful reload cancels the unread response body", async () => {
    seedKubeconfig();
    seedEmbersynthConfig();
    const body = countingBody(LARGE_BODY_BYTES);
    installFetch(() => new Response(body.stream, { status: 200 }));

    const result = await applyEmbersynthGateway();

    expect(result.statusSection.phase).toBe("Running");
    expect(result.statusSection.conditions[0]?.reason).toBe("EmbersynthReloaded");
    expect(body.cancelled).toBe(true);
    expect(body.pulled).toBeLessThanOrEqual(MAX_PULLED_BYTES);
  });

  test.each([200, 503])(
    "catalog reload status %i cancels the unread sirius response body",
    async (status) => {
      const body = countingBody(LARGE_BODY_BYTES);
      installFetch(() => new Response(body.stream, { status }));
      seedKubeconfig([
        {
          name: "gw",
          endpoint: "",
          kind: "gateway",
          cloud: { provider: "sirius", baseUrl: "http://gw.test:3000" },
        },
      ]);

      await reloadAllGatewayNodesOfKind("sirius");

      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("http://gw.test:3000/providers/reload");
      expect(body.cancelled).toBe(true);
      expect(body.pulled).toBeLessThanOrEqual(MAX_PULLED_BYTES);
    },
  );

  test("a multi-byte failure preview survives the body cap", async () => {
    seedKubeconfig();
    seedSiriusProviders();
    const firstChunk = new TextEncoder().encode("é".repeat(600));
    const body = countingBody(LARGE_BODY_BYTES, firstChunk);
    installFetch(() => new Response(body.stream, { status: 502 }));

    const result = await applySiriusGateway();

    const message = result.statusSection.conditions[0]?.message ?? "";
    expect(result.statusSection.phase).toBe("Failed");
    expect(result.statusSection.conditions[0]?.reason).toBe("SiriusReloadFailed");
    expect(message.endsWith(`: ${"é".repeat(500)}`)).toBe(true);
    expect(message).not.toContain("\uFFFD");
    expect(body.pulled).toBeLessThanOrEqual(MAX_PULLED_BYTES);
    expect(body.cancelled).toBe(true);
  });

  test("a non-2xx empty body does not append a trailing preview separator", async () => {
    seedKubeconfig();
    seedSiriusProviders();
    installFetch(() => new Response("", { status: 500 }));

    const result = await applySiriusGateway();

    const message = result.statusSection.conditions[0]?.message ?? "";
    expect(result.statusSection.phase).toBe("Failed");
    expect(result.statusSection.conditions[0]?.reason).toBe("SiriusReloadFailed");
    expect(message).toMatch(/returned 500$/);
    expect(message).not.toMatch(/: $/);
  });
});
