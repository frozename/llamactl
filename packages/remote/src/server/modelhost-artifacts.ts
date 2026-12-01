import { resolveSecret } from "@llamactl/core/config/secret";
import { randomUUID } from "node:crypto";
import { type ClientRequest, type IncomingMessage, request } from "node:http";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import type { ArtifactPrefetch } from "../workload/modelhost-schema.js";

import { constants, open } from "../safe-fs.js";

const CONTROL_PATH = "/__llamactl_fast_load";
const MARKER_NAME = "llamactl-fast-load-identity.json";
const MAX_CONTROL_RESPONSE_BYTES = 16 * 1024;
const MAX_MARKER_BYTES = 512;

const IdentitySchema = z.object({
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  mountId: z.string().regex(/^[a-f0-9]{32}$/),
});

const StatusSchema = IdentitySchema.extend({
  blockBytes: z
    .int()
    .min(4096)
    .max(64 * 1024 * 1024)
    .multipleOf(4096),
  artifacts: z.record(
    z.string(),
    z.object({ blocks: z.int().positive(), size: z.int().positive() }),
  ),
});

const PrefetchReplySchema = IdentitySchema.extend({
  activationId: z.string(),
  path: z.string(),
  index: z.int().nonnegative(),
  outcome: z.enum(["stored", "cached", "budget_full"]),
  originBytes: z.int().nonnegative(),
});

async function controlJson(
  port: number,
  token: string,
  path: string,
  signal: AbortSignal,
  body?: unknown,
): Promise<unknown> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers =
    payload === undefined
      ? { authorization: `Bearer ${token}` }
      : {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        };
  const aborted = Promise.withResolvers<never>();
  let connection: ClientRequest | undefined;
  let response: IncomingMessage | undefined;
  const abort = (): void => {
    connection?.destroy();
    response?.destroy();
    aborted.reject(signal.reason);
  };
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });
  try {
    // A dedicated loopback connection keeps the owner credential off ambient HTTP proxies.
    const opened = new Promise<IncomingMessage>((resolve, reject) => {
      connection = request(
        {
          agent: false,
          hostname: "127.0.0.1",
          port,
          path: CONTROL_PATH + path,
          method: payload === undefined ? "GET" : "POST",
          headers,
        },
        resolve,
      );
      connection.once("error", reject);
      connection.end(payload);
    }).catch(() => {
      throw new Error("artifact prefetch control request failed");
    });
    response = await Promise.race([opened, aborted.promise]);
    return await Promise.race([readControlReply(response), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
    response?.destroy();
  }
}

async function readControlReply(response: IncomingMessage): Promise<unknown> {
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error(
      `artifact prefetch control request returned HTTP ${String(response.statusCode)}`,
    );
  }
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let text = "";
    for await (const chunk of response as AsyncIterable<Buffer>) {
      bytes += chunk.byteLength;
      if (bytes > MAX_CONTROL_RESPONSE_BYTES) throw new Error("control response too large");
      text += decoder.decode(chunk, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch {
    throw new Error("artifact prefetch control response was invalid");
  }
}

async function verifyHostedModel(
  modelPath: string,
  modelSize: number,
  device: number,
): Promise<void> {
  const handle = await open(
    modelPath,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== modelSize || info.dev !== device) {
      throw new Error("hosted model metadata does not match cache mount");
    }
  } finally {
    await handle.close();
  }
}

async function readMountIdentity(
  modelPath: string,
  modelSize: number,
): Promise<z.infer<typeof IdentitySchema>> {
  const marker = join(dirname(modelPath), MARKER_NAME);
  const handle = await open(
    marker,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_MARKER_BYTES) {
      throw new Error("invalid marker size or file type");
    }
    await verifyHostedModel(modelPath, modelSize, info.dev);
    const content = Buffer.alloc(MAX_MARKER_BYTES + 1);
    const { bytesRead } = await handle.read(content, 0, content.length, 0);
    if (bytesRead !== info.size) throw new Error("mount marker changed during read");
    return IdentitySchema.parse(JSON.parse(content.subarray(0, bytesRead).toString("utf8")));
  } finally {
    await handle.close();
  }
}

async function checkMountIdentity(
  path: string,
  status: z.infer<typeof StatusSchema>,
  modelSize: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const abort = Promise.withResolvers<never>();
  const onAbort = (): void => {
    abort.reject(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const marker = await Promise.race([readMountIdentity(path, modelSize), abort.promise]);
    if (marker.manifestSha256 !== status.manifestSha256 || marker.mountId !== status.mountId) {
      throw new Error("mount marker does not match authenticated sidecar");
    }
  } catch {
    signal.throwIfAborted();
    throw new Error("artifact prefetch mount identity could not be verified");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function cacheToken(ref: string, env: NodeJS.ProcessEnv): string {
  try {
    const token = resolveSecret(ref, env);
    if (/^[a-zA-Z0-9_-]{20,128}$/.test(token)) return token;
  } catch {
    // The resolver's details can include the referenced owner path.
  }
  throw new Error("artifact prefetch control token could not be resolved");
}

function parseStatus(
  reply: unknown,
  config: ArtifactPrefetch,
  modelPath: string,
): z.infer<typeof StatusSchema> & { modelSize: number } {
  const status = StatusSchema.safeParse(reply);
  if (!status.success || status.data.manifestSha256 !== config.manifestSha256) {
    throw new Error("artifact prefetch manifest does not match authenticated sidecar");
  }
  const { artifacts, blockBytes } = status.data;
  const model = artifacts[`/${basename(modelPath)}`];
  if (model === undefined) {
    throw new Error("artifact prefetch manifest does not contain the hosted model");
  }
  if (config.blocks.length * blockBytes > config.maxBytes) {
    throw new Error("artifact prefetch exceeds the activation byte budget");
  }
  if (config.blocks.some(({ path, index }) => index >= (artifacts[path]?.blocks ?? 0))) {
    throw new Error("artifact prefetch includes an unlisted block");
  }
  return { ...status.data, modelSize: model.size };
}

function parsePrefetchReply(
  reply: unknown,
  request: Omit<z.infer<typeof PrefetchReplySchema>, "outcome" | "originBytes">,
  blockBytes: number,
): z.infer<typeof PrefetchReplySchema> {
  const parsed = PrefetchReplySchema.safeParse(reply);
  if (!parsed.success || parsed.data.originBytes > blockBytes) {
    throw new Error("artifact prefetch acknowledgement was invalid");
  }
  if (
    Object.entries(request).some(
      ([key, value]) => parsed.data[key as keyof typeof request] !== value,
    )
  ) {
    throw new Error("artifact prefetch acknowledgement did not match the requested block");
  }
  return parsed.data;
}

async function prepareModelHostArtifacts(
  config: ArtifactPrefetch,
  modelPath: string,
  env: NodeJS.ProcessEnv,
  callerSignal?: AbortSignal,
): Promise<{
  type: "artifact-prefetch";
  activationId: string;
  originBytes: number;
  storedBlocks: number;
  cachedBlocks: number;
  skippedBlocks: number;
  elapsedMs: number;
}> {
  const started = performance.now();
  const deadline = AbortSignal.timeout(config.timeoutMs);
  const signal = callerSignal === undefined ? deadline : AbortSignal.any([callerSignal, deadline]);
  try {
    signal.throwIfAborted();
    const token = cacheToken(config.tokenRef, env);
    const status = parseStatus(
      await controlJson(config.port, token, "/status", signal),
      config,
      modelPath,
    );
    const { mountId, manifestSha256, blockBytes } = status;
    await checkMountIdentity(modelPath, status, status.modelSize, signal);

    const activationId = randomUUID().replaceAll("-", "");
    const receipt = {
      type: "artifact-prefetch" as const,
      activationId,
      originBytes: 0,
      storedBlocks: 0,
      cachedBlocks: 0,
      skippedBlocks: 0,
    };
    for (const block of config.blocks) {
      signal.throwIfAborted();
      const request = { ...block, activationId, mountId, manifestSha256 };
      const reply = parsePrefetchReply(
        await controlJson(config.port, token, "/prefetch-block", signal, request),
        request,
        blockBytes,
      );
      receipt.originBytes += reply.originBytes;
      switch (reply.outcome) {
        case "stored":
          receipt.storedBlocks += 1;
          break;
        case "cached":
          receipt.cachedBlocks += 1;
          break;
        case "budget_full":
          receipt.skippedBlocks += 1;
          break;
      }
    }
    signal.throwIfAborted();
    return { ...receipt, elapsedMs: Math.round(performance.now() - started) };
  } catch (error) {
    if (callerSignal?.aborted) throw new Error("artifact prefetch cancelled");
    if (deadline.aborted) throw new Error("artifact prefetch timed out");
    throw error;
  }
}

export function modelHostArtifactPreparation<T extends { launch: { args: string[] } }>(
  config: ArtifactPrefetch,
  buildCommand: () => Promise<T>,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  onEvent?: (event: unknown) => void,
): () => Promise<{ command: T; receipt: Awaited<ReturnType<typeof prepareModelHostArtifacts>> }> {
  let prepared:
    | Promise<{ command: T; receipt: Awaited<ReturnType<typeof prepareModelHostArtifacts>> }>
    | undefined;
  const prepare = async (): NonNullable<typeof prepared> => {
    const command = await buildCommand();
    const { launch } = command;
    const modelFlag = launch.args.indexOf("-m");
    const modelPath = modelFlag < 0 ? undefined : launch.args[modelFlag + 1];
    if (modelPath === undefined)
      throw new Error("artifact prefetch could not resolve the hosted model path");
    const receipt = await prepareModelHostArtifacts(config, modelPath, env, signal);
    onEvent?.(receipt);
    if (signal?.aborted) throw new Error("artifact prefetch cancelled");
    return { command, receipt };
  };
  return () => {
    prepared ??= prepare();
    return prepared;
  };
}
