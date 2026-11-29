import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { hashToken } from "../src/server/auth.js";
import {
  createTunnelClient,
  createTunnelServer,
  encodeTunnelMessage,
  parseTunnelMessage,
  type TunnelClient,
  type TunnelMessage,
  type TunnelReq,
  type TunnelServer,
  type TunnelSubscription,
} from "../src/tunnel/index.js";

/**
 * #367 — a tunnel subscription that reaches its terminal state before
 * subscribe() returns must not be retained as cancellable, and a throwing
 * subscribe() must still terminate the stream and release its idle slot.
 */

const BEARER = "retention-bearer";
const NODE = "retention-node";

interface Harness {
  server: TunnelServer;
  client: TunnelClient;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function connect(
  handleSubscription: (req: TunnelReq) => TunnelSubscription,
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "tunnel-retention-"));
  const server = createTunnelServer({
    expectedBearerHash: hashToken(BEARER),
    journalPath: join(dir, "journal.jsonl"),
  });
  const bun = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      return server.handleUpgrade(req, srv) ?? new Response("404", { status: 404 });
    },
    websocket: server.websocket,
  });
  cleanups.push(() => {
    void bun.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });
  const client = createTunnelClient({
    url: `ws://127.0.0.1:${String(bun.port ?? 0)}/tunnel`,
    bearer: BEARER,
    nodeName: NODE,
    handleRequest: (): Promise<unknown> => Promise.resolve(null),
    handleSubscription,
    initialAttemptTimeoutMs: 2_000,
    heartbeat: { intervalMs: 0 },
  });
  await client.start();
  cleanups.push(() => {
    client.stop();
  });
  return { server, client };
}

async function settledSoon(promise: Promise<void>): Promise<boolean> {
  return await Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => {
      setTimeout(() => {
        resolve(false);
      }, 50);
    }),
  ]);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function signalSoon(promise: Promise<void>): Promise<"settled" | "timeout"> {
  return await Promise.race([
    promise.then(() => "settled" as const),
    new Promise<"timeout">((resolve) => {
      setTimeout(() => {
        resolve("timeout");
      }, 500);
    }),
  ]);
}

type NextOutcome =
  | { kind: "result"; result: IteratorResult<unknown> }
  | { kind: "error"; error: unknown }
  | "timeout";

async function boundedNext(iterator: AsyncIterator<unknown>): Promise<NextOutcome> {
  return await Promise.race([
    iterator.next().then(
      (result): NextOutcome => ({ kind: "result", result }),
      (error: unknown): NextOutcome => ({ kind: "error", error }),
    ),
    new Promise<NextOutcome>((resolve) => {
      setTimeout(() => {
        resolve("timeout");
      }, 500);
    }),
  ]);
}

async function drain(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const iterator = iterable[Symbol.asyncIterator]();
  const events: unknown[] = [];
  for (;;) {
    const outcome = await boundedNext(iterator);
    if (outcome === "timeout") throw new Error("timed out waiting for tunnel stream");
    if (outcome.kind === "error") throw outcome.error;
    if (outcome.result.done === true) return events;
    events.push(outcome.result.value);
  }
}

function firstOutcome(iterable: AsyncIterable<unknown>): Promise<NextOutcome> {
  return boundedNext(iterable[Symbol.asyncIterator]());
}

function errorFromOutcome(outcome: NextOutcome): Error {
  expect(typeof outcome).toBe("object");
  if (typeof outcome !== "object") throw new Error("unreachable");
  expect(outcome.kind).toBe("error");
  if (outcome.kind !== "error") throw new Error("unreachable");
  expect(outcome.error).toBeInstanceOf(Error);
  if (!(outcome.error instanceof Error)) throw new Error("unreachable");
  return outcome.error;
}

interface RawCentral {
  client: TunnelClient;
  frames: TunnelMessage[];
  sendReq: (id: string) => void;
}

/** A bare central that acks the hello, forwards raw req frames and records
 *  every frame the client ships, so tests can count terminal frames and
 *  reuse a req id (which TunnelServer.sendSubscribe never does). */
async function connectRaw(
  handleSubscription: (req: TunnelReq) => TunnelSubscription,
): Promise<RawCentral> {
  const frames: TunnelMessage[] = [];
  let peer: { send: (data: string) => void } | null = null;
  const bun = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      return srv.upgrade(req) ? undefined : new Response("404", { status: 404 });
    },
    websocket: {
      message(ws, raw): void {
        const msg = parseTunnelMessage(typeof raw === "string" ? raw : raw.toString("utf8"));
        if (!msg) return;
        frames.push(msg);
        if (msg.type === "hello") {
          peer = ws;
          ws.send(encodeTunnelMessage({ type: "hello-ack", serverTime: new Date().toISOString() }));
        }
      },
    },
  });
  cleanups.push(() => {
    void bun.stop(true);
  });
  const client = createTunnelClient({
    url: `ws://127.0.0.1:${String(bun.port ?? 0)}/tunnel`,
    bearer: BEARER,
    nodeName: NODE,
    handleRequest: (): Promise<unknown> => Promise.resolve(null),
    handleSubscription,
    initialAttemptTimeoutMs: 2_000,
    heartbeat: { intervalMs: 0 },
  });
  await client.start();
  cleanups.push(() => {
    client.stop();
  });
  return {
    client,
    frames,
    sendReq: (id: string): void => {
      if (!peer) throw new Error("no tunnel peer connected");
      peer.send(
        encodeTunnelMessage({
          type: "req",
          id,
          method: "anything",
          params: { type: "subscription", input: null },
        }),
      );
    },
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function streamDones(frames: TunnelMessage[], id: string): TunnelMessage[] {
  return frames.filter((f) => f.type === "stream-done" && f.id === id);
}

describe("tunnel client: subscription retention (#367)", () => {
  test("a subscription that completes synchronously inside subscribe() is not retained (#367)", async () => {
    let cancels = 0;
    const { server, client } = await connect(() => ({
      subscribe(handlers): { cancel: () => void } {
        handlers.onEvent("a");
        handlers.onComplete();
        return {
          cancel: (): void => {
            cancels += 1;
          },
        };
      },
    }));
    const events = await drain(
      server.sendSubscribe(NODE, {
        id: "sync-complete",
        method: "anything",
        params: { type: "subscription", input: null },
      }),
    );
    expect(events).toEqual(["a"]);
    client.stop();
    expect(cancels).toBe(0);
  });

  test("a subscription that errors synchronously inside subscribe() is not retained (#367)", async () => {
    let cancels = 0;
    const { server, client } = await connect(() => ({
      subscribe(handlers): { cancel: () => void } {
        handlers.onError(new Error("sync boom"));
        return {
          cancel: (): void => {
            cancels += 1;
          },
        };
      },
    }));
    const outcome = await firstOutcome(
      server.sendSubscribe(NODE, {
        id: "sync-error",
        method: "anything",
        params: { type: "subscription", input: null },
      }),
    );
    expect(errorFromOutcome(outcome).message).toContain("sync boom");
    client.stop();
    expect(cancels).toBe(0);
  });

  test("a subscribe() that throws sends stream-done and releases its in-flight slot (#367)", async () => {
    const { server, client } = await connect(() => ({
      subscribe(): { cancel: () => void } {
        throw new Error("subscribe exploded");
      },
    }));
    const outcome = await firstOutcome(
      server.sendSubscribe(NODE, {
        id: "sub-throws",
        method: "anything",
        params: { type: "subscription", input: null },
      }),
    );
    expect(errorFromOutcome(outcome).message).toContain("subscribe exploded");
    expect(await settledSoon(client.whenIdle())).toBe(true);
  });

  test("a still-open subscription is cancelled exactly once on client.stop()", async () => {
    let cancels = 0;
    const opened = deferred();
    const { server, client } = await connect(() => ({
      subscribe(): { cancel: () => void } {
        opened.resolve();
        return {
          cancel: (): void => {
            cancels += 1;
          },
        };
      },
    }));
    const iterable = server.sendSubscribe(NODE, {
      id: "sub-open",
      method: "anything",
      params: { type: "subscription", input: null },
    });
    const iterator = iterable[Symbol.asyncIterator]();
    const first = boundedNext(iterator);
    expect(await signalSoon(opened.promise)).toBe("settled");
    client.stop();
    expect(cancels).toBe(1);
    await first;
  });

  test("an asynchronously completing subscription is not cancelled on client.stop()", async () => {
    let cancels = 0;
    const { server, client } = await connect(() => ({
      subscribe(handlers): { cancel: () => void } {
        queueMicrotask(() => {
          handlers.onEvent("async-event");
          handlers.onComplete();
        });
        return {
          cancel: (): void => {
            cancels += 1;
          },
        };
      },
    }));
    const events = await drain(
      server.sendSubscribe(NODE, {
        id: "async-complete",
        method: "anything",
        params: { type: "subscription", input: null },
      }),
    );
    expect(events).toEqual(["async-event"]);
    client.stop();
    expect(cancels).toBe(0);
  });

  test("a stale subscription's late terminal does not unregister a newer one sharing its id (#367)", async () => {
    const cancels = [0, 0];
    const handlers: Parameters<TunnelSubscription["subscribe"]>[0][] = [];
    const { client, sendReq } = await connectRaw(() => ({
      subscribe(h): { cancel: () => void } {
        const slot = handlers.length;
        handlers.push(h);
        return {
          cancel: (): void => {
            cancels[slot] = (cancels[slot] ?? 0) + 1;
          },
        };
      },
    }));
    sendReq("dup");
    await waitUntil(() => handlers.length === 1);
    sendReq("dup");
    await waitUntil(() => handlers.length === 2);
    // The older subscription terminates late, after the newer one has
    // taken over the id: it must not evict the newer handle.
    handlers[0]?.onComplete();
    client.stop();
    expect(cancels).toEqual([0, 1]);
  });

  test("a stale subscription's late error does not unregister a newer one sharing its id (#367)", async () => {
    const cancels = [0, 0];
    const handlers: Parameters<TunnelSubscription["subscribe"]>[0][] = [];
    const { client, sendReq } = await connectRaw(() => ({
      subscribe(h): { cancel: () => void } {
        const slot = handlers.length;
        handlers.push(h);
        return {
          cancel: (): void => {
            cancels[slot] = (cancels[slot] ?? 0) + 1;
          },
        };
      },
    }));
    sendReq("dup-err");
    await waitUntil(() => handlers.length === 1);
    sendReq("dup-err");
    await waitUntil(() => handlers.length === 2);
    handlers[0]?.onError(new Error("late boom"));
    client.stop();
    expect(cancels).toEqual([0, 1]);
  });

  test("a handler that completes twice ships exactly one stream-done (#367)", async () => {
    const { frames, sendReq } = await connectRaw((req) => ({
      subscribe(h): { cancel: () => void } {
        if (req.id === "double-complete") {
          h.onComplete();
          h.onComplete();
          queueMicrotask(() => {
            h.onComplete();
          });
        } else {
          setTimeout(() => {
            h.onComplete();
          }, 20);
        }
        return { cancel: (): void => undefined };
      },
    }));
    sendReq("double-complete");
    sendReq("fence");
    await waitUntil(() => streamDones(frames, "fence").length === 1);
    expect(streamDones(frames, "double-complete")).toHaveLength(1);
  });

  test("a handler that errors then completes ships exactly one stream-done (#367)", async () => {
    const { frames, sendReq } = await connectRaw((req) => ({
      subscribe(h): { cancel: () => void } {
        if (req.id === "error-then-complete") {
          queueMicrotask(() => {
            h.onError(new Error("first terminal"));
            h.onComplete();
          });
        } else {
          setTimeout(() => {
            h.onComplete();
          }, 20);
        }
        return { cancel: (): void => undefined };
      },
    }));
    sendReq("error-then-complete");
    sendReq("fence");
    await waitUntil(() => streamDones(frames, "fence").length === 1);
    const dones = streamDones(frames, "error-then-complete");
    expect(dones).toHaveLength(1);
    expect(dones[0]).toMatchObject({ ok: false });
  });
});
