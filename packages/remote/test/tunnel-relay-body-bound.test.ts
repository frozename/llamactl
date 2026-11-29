import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TunnelServer } from "../src/tunnel/index.js";
import type { TunnelReq, TunnelRes } from "../src/tunnel/messages.js";

import { existsSync, mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { generateToken } from "../src/server/auth.js";
import { handleTunnelRelay, TUNNEL_RELAY_MAX_BODY_BYTES } from "../src/server/tunnel-relay.js";
import { TUNNEL_MAX_FRAME_BYTES } from "../src/tunnel/messages.js";

// RED pin for #367: the relay must bound request bodies before JSON
// parsing, including streamed bodies with no content-length.

const dir = mkdtempSync(join(tmpdir(), "tunnel-relay-body-bound-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const operator = generateToken();

const FIXED_RES: TunnelRes = { type: "res", id: "x", result: { ok: true } };

async function* oneValueIterable(): AsyncGenerator<unknown, void, void> {
  await Promise.resolve();
  yield { event: "one" };
}

function stubTunnel(): {
  calls: { nodeName: string; req: Omit<TunnelReq, "type"> }[];
  subCalls: { nodeName: string; req: Omit<TunnelReq, "type"> }[];
  server: TunnelServer;
} {
  const calls: { nodeName: string; req: Omit<TunnelReq, "type"> }[] = [];
  const subCalls: { nodeName: string; req: Omit<TunnelReq, "type"> }[] = [];
  const server = {
    send: (nodeName: string, req: Omit<TunnelReq, "type">): Promise<TunnelRes> => {
      calls.push({ nodeName, req });
      return Promise.resolve(FIXED_RES);
    },
    sendSubscribe: (nodeName: string, req: Omit<TunnelReq, "type">): AsyncIterable<unknown> => {
      subCalls.push({ nodeName, req });
      return oneValueIterable();
    },
  } as unknown as TunnelServer;
  return { calls, subCalls, server };
}

function journalPathFor(name: string): string {
  return join(dir, `${name}.jsonl`);
}

function journalText(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

const BODY_PREFIX = `{"method":"nodeFacts","type":"query","input":"`;
const BODY_SUFFIX = `"}`;

function paddingLengthFor(totalBytes: number): number {
  const length = totalBytes - BODY_PREFIX.length - BODY_SUFFIX.length;
  if (length < 0) throw new Error("totalBytes is too small for the JSON envelope");
  return length;
}

function paddedBody(totalBytes: number): string {
  const paddingLength = paddingLengthFor(totalBytes);
  const body = `${BODY_PREFIX}${"a".repeat(paddingLength)}${BODY_SUFFIX}`;
  if (Buffer.byteLength(body, "utf8") !== totalBytes) {
    throw new Error("paddedBody did not produce the requested byte length");
  }
  return body;
}

interface ReqOpts {
  bearer?: string;
  rawBody?: string;
}

function buildReq(rawUrl: string, opts: ReqOpts = {}): { req: Request; url: URL } {
  const url = new URL(rawUrl);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.bearer !== undefined) headers["authorization"] = `Bearer ${opts.bearer}`;
  const init: RequestInit = { method: "POST", headers };
  if (opts.rawBody !== undefined) init.body = opts.rawBody;
  return { req: new Request(url.href, init), url };
}

function streamedBodyRequest(rawUrl: string, totalBytes: number): { req: Request; url: URL } {
  const url = new URL(rawUrl);
  const bytes = new TextEncoder().encode(paddedBody(totalBytes));
  const chunkBytes = 1024 * 1024;
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller): void {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkBytes, bytes.length);
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  });
  const init = {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${operator.token}`,
    },
    body,
    duplex: "half",
  } as RequestInit;
  return { req: new Request(url.href, init), url };
}

/**
 * A request whose content-length header is set explicitly (Bun's Request
 * only derives one for non-stream bodies) over a stream that records
 * whether it was ever pulled. highWaterMark 0 keeps the stream from
 * pre-pulling before a reader asks.
 */
function declaredLengthRequest(
  rawUrl: string,
  declaredBytes: number,
  actualBytes: number,
): { req: Request; url: URL; pulls: () => number } {
  const url = new URL(rawUrl);
  const bytes = new TextEncoder().encode(paddedBody(actualBytes));
  const chunkBytes = 1024 * 1024;
  let offset = 0;
  let pullCount = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        pullCount += 1;
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        const end = Math.min(offset + chunkBytes, bytes.length);
        controller.enqueue(bytes.slice(offset, end));
        offset = end;
      },
    },
    { highWaterMark: 0 },
  );
  const init = {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(declaredBytes),
      authorization: `Bearer ${operator.token}`,
    },
    body,
    duplex: "half",
  } as RequestInit;
  const req = new Request(url.href, init);
  if (req.headers.get("content-length") !== String(declaredBytes)) {
    throw new Error("Request did not keep the explicit content-length header");
  }
  return { req, url, pulls: () => pullCount };
}

const OVERSIZED_BODY = paddedBody(TUNNEL_MAX_FRAME_BYTES + 1);
const BOUNDARY_BODY = paddedBody(TUNNEL_MAX_FRAME_BYTES);

describe("handleTunnelRelay body bound", () => {
  test("a body of TUNNEL_MAX_FRAME_BYTES + 1 bytes is 413, send is never called, no journal", async () => {
    const { calls, server } = stubTunnel();
    const journal = journalPathFor("over-cap");
    const { req, url } = buildReq("http://agent.test/tunnel-relay/node-a", {
      bearer: operator.token,
      rawBody: OVERSIZED_BODY,
    });
    const res = await handleTunnelRelay(req, url, server, operator.hash, journal);
    expect(res.status).toBe(413);
    expect(calls).toHaveLength(0);
    expect(journalText(journal)).toBe("");
  });

  test("a streamed body with no content-length that grows past the cap is 413 and is not forwarded", async () => {
    const { calls, server } = stubTunnel();
    const { req, url } = streamedBodyRequest(
      "http://agent.test/tunnel-relay/node-a",
      TUNNEL_MAX_FRAME_BYTES + 1024 * 1024,
    );
    const res = await handleTunnelRelay(
      req,
      url,
      server,
      operator.hash,
      journalPathFor("streamed-over-cap"),
    );
    expect(res.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  test("a declared content-length over the cap is 413 before the body is ever read", async () => {
    const { calls, server } = stubTunnel();
    const { req, url, pulls } = declaredLengthRequest(
      "http://agent.test/tunnel-relay/node-a",
      TUNNEL_RELAY_MAX_BODY_BYTES + 1,
      1024,
    );
    const res = await handleTunnelRelay(
      req,
      url,
      server,
      operator.hash,
      journalPathFor("declared-over-cap"),
    );
    expect(res.status).toBe(413);
    expect(pulls()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("a declared content-length at the cap with a stream past it is refused by the streaming bound", async () => {
    const { calls, server } = stubTunnel();
    const { req, url, pulls } = declaredLengthRequest(
      "http://agent.test/tunnel-relay/node-a",
      TUNNEL_RELAY_MAX_BODY_BYTES,
      TUNNEL_RELAY_MAX_BODY_BYTES + 1024 * 1024,
    );
    const res = await handleTunnelRelay(
      req,
      url,
      server,
      operator.hash,
      journalPathFor("declared-under-stream-over"),
    );
    expect(res.status).toBe(413);
    expect(pulls()).toBeGreaterThan(0);
    expect(calls).toHaveLength(0);
  });

  test("?stream=true over the cap is 413 and sendSubscribe is never called", async () => {
    const { calls, subCalls, server } = stubTunnel();
    const { req, url } = buildReq("http://agent.test/tunnel-relay/node-a?stream=true", {
      bearer: operator.token,
      rawBody: OVERSIZED_BODY,
    });
    const res = await handleTunnelRelay(
      req,
      url,
      server,
      operator.hash,
      journalPathFor("sse-over-cap"),
    );
    expect(res.status).toBe(413);
    expect(subCalls).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  test("a body of exactly TUNNEL_MAX_FRAME_BYTES is forwarded unchanged", async () => {
    const { calls, server } = stubTunnel();
    const { req, url } = buildReq("http://agent.test/tunnel-relay/node-a", {
      bearer: operator.token,
      rawBody: BOUNDARY_BODY,
    });
    const res = await handleTunnelRelay(req, url, server, operator.hash, journalPathFor("at-cap"));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.req.method).toBe("nodeFacts");
    const params = calls[0]?.req.params as { input?: unknown } | undefined;
    expect((params?.input as string).length).toBe(paddingLengthFor(TUNNEL_MAX_FRAME_BYTES));
  });

  test("auth still runs first: an oversized body without a bearer is 401", async () => {
    const { calls, server } = stubTunnel();
    const { req, url } = buildReq("http://agent.test/tunnel-relay/node-a", {
      rawBody: OVERSIZED_BODY,
    });
    const res = await handleTunnelRelay(
      req,
      url,
      server,
      operator.hash,
      journalPathFor("over-cap-noauth"),
    );
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});
