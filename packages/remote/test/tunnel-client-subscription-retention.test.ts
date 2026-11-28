import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { hashToken } from "../src/server/auth.js";
import {
  createTunnelClient,
  createTunnelServer,
  type TunnelClient,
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
});
