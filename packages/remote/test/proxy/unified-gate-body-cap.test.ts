// Part of #367
import { openaiProxy, routingCatalog } from "@llamactl/core";
import { resolveEnv } from "@llamactl/core/env";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as createProxyModule from "../../src/proxy/create-proxy.js";
import {
  type BackendExecutor,
  type BackendExecutorDescription,
  createProxy,
} from "../../src/proxy/create-proxy.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";

const CAP = 10 * 1024 * 1024;
const CHUNK = 1024 * 1024;

let sandbox = "";
let resolved: ReturnType<typeof resolveEnv>;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "llamactl-unified-gate-body-cap-"));
  resolved = resolveEnv({
    DEV_STORAGE: sandbox,
    LOCAL_AI_RUNTIME_DIR: sandbox,
    LLAMA_CPP_MODELS: join(sandbox, "models"),
  });
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
});

interface BodySource {
  readonly stream: ReadableStream<Uint8Array>;
  readonly pulledBytes: number;
  readonly cancelled: boolean;
}

function makeBodySource(bytes: Uint8Array, chunkBytes = CHUNK): BodySource {
  let offset = 0;
  let pulledBytes = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + chunkBytes, bytes.byteLength);
        const chunk = bytes.subarray(offset, end);
        offset = end;
        pulledBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel(): void {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get pulledBytes(): number {
      return pulledBytes;
    },
    get cancelled(): boolean {
      return cancelled;
    },
  };
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

interface ExecutorCall {
  publicModelId: string;
  bodySha256: string | null;
}

interface Harness {
  proxy: ReturnType<typeof createProxy>;
  executorCalls: ExecutorCall[];
  passthroughCalls: Request[];
}

function buildHarness(
  options: { readExecutorBody?: boolean; env?: NodeJS.ProcessEnv } = {},
): Harness {
  const readExecutorBody = options.readExecutorBody ?? true;
  const executorCalls: ExecutorCall[] = [];
  const passthroughCalls: Request[] = [];
  const recordingExecutor: BackendExecutor = {
    describe: (): BackendExecutorDescription => ({
      id: "recording-executor",
      backendKinds: [],
      transports: [],
    }),
    execute: async (envelope, ctx): Promise<Response> => {
      const bodySha256 = readExecutorBody ? sha256Text(await ctx.req.text()) : null;
      executorCalls.push({ publicModelId: envelope.publicModelId, bodySha256 });
      return Response.json({ via: "executor" });
    },
    cancel: (): boolean => false,
    drain: (): Promise<void> => Promise.resolve(),
    close: (): Promise<void> => Promise.resolve(),
  };
  const recordingPassthrough = (req: Request): Promise<Response> => {
    passthroughCalls.push(req);
    return Promise.resolve(Response.json({ via: "passthrough" }));
  };
  const proxy = createProxy({
    env: options.env ?? { LLAMACTL_UNIFIED_PROXY: "1" },
    resolved,
    executor: recordingExecutor,
    catalog: () => routingCatalog.buildRouteCatalog({ routes: [], nodeId: "node1" }),
    passthrough: recordingPassthrough,
    nodeId: "node1",
  });
  return { proxy, executorCalls, passthroughCalls };
}

function embeddingsRequest(
  source: BodySource,
  contentType = "application/json",
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request("http://agent.test/v1/embeddings", {
    method: "POST",
    headers: { "content-type": contentType, ...extraHeaders },
    body: source.stream,
    duplex: "half",
  } as RequestInit);
}

function paddingJsonBytes(totalBytes: number): Uint8Array {
  const prefix = '{"input":"';
  const suffix = '"}';
  const paddingBytes = totalBytes - prefix.length - suffix.length;
  return new TextEncoder().encode(`${prefix}${"x".repeat(paddingBytes)}${suffix}`);
}

function fillerBytes(totalBytes: number): Uint8Array {
  return new Uint8Array(totalBytes).fill(120);
}

async function settleCancel(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function expectRunningCapRejection(
  res: Response,
  source: BodySource,
  executorCalls: ExecutorCall[],
): Promise<void> {
  expect(res.status).toBe(413);
  expect(await res.text()).toBe("Payload Too Large");
  expect(source.pulledBytes).toBeLessThanOrEqual(CAP + CHUNK);
  await settleCancel();
  expect(source.cancelled).toBe(true);
  expect(executorCalls).toHaveLength(0);
}

test("r1: create-proxy exports the ten MiB unified gate body cap", () => {
  const exportedCap = (createProxyModule as Record<string, unknown>)[
    "UNIFIED_PROXY_MAX_BODY_BYTES"
  ];
  expect(exportedCap).toBe(10_485_760);
});

test("r2: an over-cap declared content-length is rejected before the stream is pulled", async () => {
  const harness = buildHarness();
  const source = makeBodySource(fillerBytes(CAP + 1));

  const res = await harness.proxy.handleRequest(
    embeddingsRequest(source, "application/json", { "content-length": String(CAP + 1) }),
  );

  expect(res.status).toBe(413);
  expect(await res.text()).toBe("Payload Too Large");
  expect(source.pulledBytes).toBe(0);
  expect(harness.executorCalls).toHaveLength(0);
  expect(harness.passthroughCalls).toHaveLength(0);
});

test("r3: an over-cap JSON stream without content-length is bounded and cancelled", async () => {
  const harness = buildHarness();
  const source = makeBodySource(fillerBytes(CAP + 2 * CHUNK));

  const res = await harness.proxy.handleRequest(embeddingsRequest(source));

  await expectRunningCapRejection(res, source, harness.executorCalls);
});

test("r4: an understated content-length cannot bypass the running byte count", async () => {
  const harness = buildHarness();
  const source = makeBodySource(fillerBytes(CAP + 2 * CHUNK));

  const res = await harness.proxy.handleRequest(
    embeddingsRequest(source, "application/json", { "content-length": "16" }),
  );

  await expectRunningCapRejection(res, source, harness.executorCalls);
});

test("g1: a JSON body exactly at the cap reaches the executor byte-for-byte", async () => {
  const harness = buildHarness();
  const bytes = paddingJsonBytes(CAP);
  expect(bytes.byteLength).toBe(CAP);
  const source = makeBodySource(bytes);

  const res = await harness.proxy.handleRequest(embeddingsRequest(source));

  expect(res.status).toBe(200);
  expect(harness.executorCalls).toHaveLength(1);
  expect(harness.executorCalls[0]?.bodySha256).toBe(sha256Bytes(bytes));
});

test("g2: multibyte UTF-8 split across tiny chunks reaches the executor byte-for-byte", async () => {
  const body = JSON.stringify({ model: "gate-cap-model", input: "héllo €" });
  const bytes = new TextEncoder().encode(body);
  for (const chunkBytes of [1, 3]) {
    const harness = buildHarness();
    const source = makeBodySource(bytes, chunkBytes);

    const res = await harness.proxy.handleRequest(embeddingsRequest(source));

    expect(res.status).toBe(200);
    expect(harness.executorCalls).toHaveLength(1);
    expect(harness.executorCalls[0]?.publicModelId).toBe("gate-cap-model");
    expect(harness.executorCalls[0]?.bodySha256).toBe(sha256Bytes(bytes));
  }
});

test("g3: a non-JSON over-cap body is not read by the gate", async () => {
  const harness = buildHarness({ readExecutorBody: false });
  const source = makeBodySource(fillerBytes(CAP + 2 * CHUNK));

  const res = await harness.proxy.handleRequest(embeddingsRequest(source, "text/plain"));

  expect(res.status).not.toBe(413);
  expect(harness.executorCalls).toHaveLength(1);
  expect(source.pulledBytes).toBe(0);
});

test("g4: with the unified flag off an over-cap JSON stream passes through untouched", async () => {
  const harness = buildHarness({ env: {} });
  const source = makeBodySource(fillerBytes(CAP + 2 * CHUNK));

  const res = await harness.proxy.handleRequest(embeddingsRequest(source));

  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ via: "passthrough" });
  expect(harness.passthroughCalls).toHaveLength(1);
  expect(harness.executorCalls).toHaveLength(0);
  expect(source.pulledBytes).toBe(0);
});
