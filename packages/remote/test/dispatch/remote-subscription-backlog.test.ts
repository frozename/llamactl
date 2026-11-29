// Issue frozename/llamactl#367 - bound the dispatch router's remote subscription backlog and event size
import * as trpcClientActual from "@trpc/client";
import { initTRPC } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { z } from "zod";

import {
  __resetDispatchClientCacheForTests,
  buildDispatchRouter,
} from "../../src/dispatch/router.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import {
  INFERENCE_RPC_STREAM_LIMITS,
  type StreamLimits,
  SUBSCRIPTION_STREAM_LIMITS,
  TUNNEL_MAX_FRAME_BYTES,
} from "../../src/tunnel/messages.js";
import { type ControllerClosedGuard, installControllerClosedGuard } from "../helpers.js";

// A stub remote client drives the router's callback bridge directly, so
// byte boundaries, synchronous callbacks and late callbacks are exact.
// mock.module is process-global and patches live bindings, so the mock
// delegates to the real client unless a test installed a stub, and
// afterAll re-registers the real exports. The copy leaves out
// `createTRPCClient`: a factory result that carries the real export under
// that key does not take effect in this bun.
const realCreateTRPCClient = trpcClientActual.createTRPCClient;
const trpcClientRest: Record<string, unknown> = Object.fromEntries(
  Object.entries(trpcClientActual).filter(([key]) => key !== "createTRPCClient"),
);
let stubClient: Record<string, unknown> | null = null;
void mock.module("@trpc/client", () => ({
  ...trpcClientRest,
  createTRPCClient: (opts: Parameters<typeof realCreateTRPCClient>[0]): unknown =>
    stubClient ?? realCreateTRPCClient(opts),
}));

const CAP = 64 * 1024;
const FRAME = 32 * 1024;
const PAD = 8 * 1024;
const N = 64;

type Mode = "park" | "paced" | "big";

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function makeDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let guard: ControllerClosedGuard;
let server: ReturnType<typeof Bun.serve> | null = null;
let previousConfig: string | undefined;
let produced = 0;
let released = makeDeferred();
const tmpDirs: string[] = [];

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- tRPC BuiltRouter internals are unnameable; the fixture serves it through fetchRequestHandler.
function createFakeAgentRouter() {
  const t = initTRPC.create();
  return t.router({
    serverLogs: t.procedure.input(z.unknown()).subscription(async function* ({ input, signal }) {
      const mode = (input as { mode?: Mode }).mode;
      const onAbort = (): void => {
        released.resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (mode === "big") {
          yield { i: 0, pad: "x".repeat(48 * 1024) };
          yield { i: 1, pad: "" };
          return;
        }
        for (let i = 0; i < N; i++) {
          if (mode === "paced") await Bun.sleep(1);
          produced += 1;
          yield { i, pad: "x".repeat(PAD) };
        }
        if (mode === "park") {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else
              signal?.addEventListener(
                "abort",
                () => {
                  resolve();
                },
                { once: true },
              );
          });
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        released.resolve();
      }
    }),
  });
}

function writeKubeconfig(port: number): void {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-remote-subscription-backlog-"));
  tmpDirs.push(dir);
  const configPath = join(dir, "config");
  writeFileSync(
    configPath,
    stringify({
      apiVersion: "llamactl/v1",
      kind: "Config",
      currentContext: "default",
      contexts: [{ name: "default", cluster: "home", user: "me", defaultNode: "remote1" }],
      clusters: [
        {
          name: "home",
          nodes: [
            { name: "local", endpoint: "inproc://local" },
            { name: "remote1", endpoint: `http://127.0.0.1:${String(port)}`, kind: "agent" },
          ],
        },
      ],
      users: [{ name: "me", token: `tok-${"x".repeat(24)}` }],
    }),
  );
  process.env["LLAMACTL_CONFIG"] = configPath;
}

beforeAll(() => {
  guard = installControllerClosedGuard();
});

afterAll(() => {
  guard.dispose();
  void mock.module("@trpc/client", () => ({
    ...trpcClientRest,
    createTRPCClient: realCreateTRPCClient,
  }));
});

beforeEach(() => {
  previousConfig = process.env["LLAMACTL_CONFIG"];
  __resetDispatchClientCacheForTests();
  produced = 0;
  released = makeDeferred();
  const router = createFakeAgentRouter();
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      fetchRequestHandler({
        req,
        endpoint: "/trpc",
        router,
        createContext: () => ({}),
      }),
  });
  writeKubeconfig(server.port ?? 0);
});

afterEach(async () => {
  await server?.stop(true);
  server = null;
  if (previousConfig === undefined) Reflect.deleteProperty(process.env, "LLAMACTL_CONFIG");
  else process.env["LLAMACTL_CONFIG"] = previousConfig;
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  stubClient = null;
  __resetDispatchClientCacheForTests();
});

interface ServerLogsCaller {
  serverLogs: (input: { workload: string; mode: Mode }) => Promise<AsyncIterable<unknown>>;
}

function buildRouter(): ReturnType<typeof buildDispatchRouter> {
  return buildDispatchRouter({
    fetchFactory: () => (input: string | URL | Request, init?: RequestInit) => fetch(input, init),
    nodeFromCtx: () => null,
    onUnresolvable: "error",
    localCallerFactory: () => {
      throw new Error("local path must not run");
    },
    streamLimits: { maxFrameBytes: FRAME, maxQueuedBytes: CAP },
  });
}

async function openStream(
  mode: Mode,
): Promise<{ iterable: AsyncIterable<unknown>; it: AsyncIterator<unknown> }> {
  const router = buildRouter();
  const caller = router.createCaller({ node: null }) as unknown as ServerLogsCaller;
  const iterable = await caller.serverLogs({ workload: "w", mode });
  return { iterable, it: iterable[Symbol.asyncIterator]() };
}

function matchesOverflow(err: unknown, re: RegExp | string): boolean {
  const e = err as {
    code?: unknown;
    message?: unknown;
    cause?: { code?: unknown; message?: unknown };
  } | null;
  if (e === null) return false;
  const coded = e.code === "stream-overflow" || e.cause?.code === "stream-overflow";
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const has = (value: unknown): boolean =>
    typeof re === "string" ? text(value).includes(re) : re.test(text(value));
  return coded && (has(e.message) || has(e.cause?.message));
}

async function drainBounded(
  it: AsyncIterator<unknown>,
  maxIterations: number,
): Promise<{ drained: number; err: unknown }> {
  let drained = 0;
  let err: unknown;
  for (let step = 0; step < maxIterations; step++) {
    const r = await Promise.race([
      it.next().then(
        (v) => ({ v }),
        (e: unknown) => ({ e }),
      ),
      Bun.sleep(500).then(() => ({ timeout: true as const })),
    ]);
    if ("timeout" in r) break;
    if ("e" in r) {
      err = r.e;
      break;
    }
    if (r.v.done) break;
    drained += 1;
  }
  return { drained, err };
}

describe("dispatch router remote subscription backlog", () => {
  test("a stalled consumer past the backlog cap releases the remote producer and ends typed (#367)", async () => {
    const { it } = await openStream("park");
    try {
      await it.next();
      const outcome = await Promise.race([
        released.promise.then(() => "released"),
        Bun.sleep(3000).then(() => "timeout"),
      ]);
      expect(outcome).toBe("released");

      const drain = await drainBounded(it, N + 1);
      const err = drain.err;
      expect(err).toBeDefined();
      expect(matchesOverflow(err, /65536-byte cap/)).toBe(true);
      expect(1 + drain.drained).toBeLessThanOrEqual(Math.ceil(CAP / PAD) + 2);
      expect(1 + drain.drained).toBeLessThan(N);
    } finally {
      await Promise.race([it.return?.(), Bun.sleep(1000)]);
    }
  }, 15_000);

  test("a consumer that keeps up streams past the cap without overflow", async () => {
    const { iterable, it } = await openStream("paced");
    try {
      const indices: number[] = [];
      for await (const event of iterable) {
        indices.push((event as { i: number }).i);
      }
      expect(indices).toEqual(Array.from({ length: N }, (_, i) => i));
    } finally {
      await Promise.race([it.return?.(), Bun.sleep(1000)]);
    }
  }, 15_000);

  test("one event above maxFrameBytes ends the stream typed (#367)", async () => {
    const { it } = await openStream("big");
    try {
      const drain = await drainBounded(it, 4);
      const err = drain.err;
      expect(err).toBeDefined();
      expect(matchesOverflow(err, /32768-byte frame cap/)).toBe(true);
      expect(drain.drained).toBe(0);
    } finally {
      await Promise.race([it.return?.(), Bun.sleep(1000)]);
    }
  }, 15_000);
});

interface Handlers {
  onData: (ev: unknown) => void;
  onError: (err: unknown) => void;
  onComplete: () => void;
}

interface StubStream {
  /** Resolves with the router's callbacks once it subscribed. */
  subscribed: Promise<Handlers>;
  /** Calls to the returned handle's unsubscribe. */
  unsubscribes: () => number;
}

/**
 * Install a stub remote client whose `path` procedure records the
 * router's callbacks. `onSubscribe` runs inside `subscribe()` before it
 * returns, for callbacks delivered synchronously.
 */
function installStub(path: string, onSubscribe?: (h: Handlers) => void): StubStream {
  let unsubscribes = 0;
  let resolve!: (h: Handlers) => void;
  const subscribed = new Promise<Handlers>((res) => {
    resolve = res;
  });
  stubClient = {
    [path]: {
      subscribe: (_input: unknown, handlers: Handlers): { unsubscribe: () => void } => {
        onSubscribe?.(handlers);
        resolve(handlers);
        return {
          unsubscribe: (): void => {
            unsubscribes += 1;
          },
        };
      },
    },
  };
  return { subscribed, unsubscribes: () => unsubscribes };
}

/** An event whose `JSON.stringify` form is exactly `bytes` bytes. */
function sized(bytes: number, tag = 0): { t: number; p: string } {
  const overhead = JSON.stringify({ t: tag, p: "" }).length;
  return { t: tag, p: "x".repeat(bytes - overhead) };
}

async function openStubStream(
  path: string,
  limits: StreamLimits | undefined,
): Promise<{ iterable: AsyncIterable<unknown>; it: AsyncIterator<unknown> }> {
  const router = buildDispatchRouter({
    fetchFactory:
      () =>
      (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
        fetch(input, init),
    nodeFromCtx: () => null,
    onUnresolvable: "error",
    localCallerFactory: () => {
      throw new Error("local path must not run");
    },
    ...(limits ? { streamLimits: limits } : {}),
  });
  const caller = router.createCaller({ node: null }) as unknown as Record<
    string,
    (input: unknown) => Promise<AsyncIterable<unknown>>
  >;
  const procedures = path.split(".");
  let target: unknown = caller;
  for (const segment of procedures) target = (target as Record<string, unknown>)[segment];
  const iterable = await (target as (input: unknown) => Promise<AsyncIterable<unknown>>)({
    workload: "w",
  });
  return { iterable, it: iterable[Symbol.asyncIterator]() };
}

async function settle(
  p: Promise<IteratorResult<unknown>>,
): Promise<{ value?: unknown; done?: boolean; err?: unknown }> {
  try {
    const r = await p;
    return { value: r.value, done: r.done === true };
  } catch (err) {
    return { err };
  }
}

function tagOf(value: unknown): number {
  return (value as { t: number }).t;
}

describe("dispatch router remote subscription caps (stub client)", () => {
  test("an event exactly maxFrameBytes is delivered; one byte more overflows typed", async () => {
    const stub = installStub("serverLogs");
    const { it } = await openStubStream("serverLogs", { maxFrameBytes: 100, maxQueuedBytes: 1000 });
    const first = it.next();
    const h = await stub.subscribed;
    h.onData(sized(100, 1));
    expect(tagOf((await first).value)).toBe(1);
    const second = it.next();
    h.onData(sized(101, 2));
    const r = await settle(second);
    expect(matchesOverflow(r.err, /101-byte event exceeds the 100-byte frame cap/)).toBe(true);
    expect(stub.unsubscribes()).toBeGreaterThan(0);
  });

  test("a backlog reaching exactly maxQueuedBytes is admitted", async () => {
    const stub = installStub("serverLogs");
    const { it } = await openStubStream("serverLogs", { maxFrameBytes: 200, maxQueuedBytes: 300 });
    const first = it.next();
    const h = await stub.subscribed;
    h.onData(sized(100, 1));
    h.onData(sized(100, 2));
    h.onData(sized(100, 3));
    h.onComplete();
    const tags = [tagOf((await first).value)];
    for (;;) {
      const r = await settle(it.next());
      expect(r.err).toBeUndefined();
      if (r.done) break;
      tags.push(tagOf(r.value));
    }
    expect(tags).toEqual([1, 2, 3]);
  });

  test("a backlog one byte past maxQueuedBytes overflows typed after the queued events", async () => {
    const stub = installStub("serverLogs");
    const { it } = await openStubStream("serverLogs", { maxFrameBytes: 200, maxQueuedBytes: 300 });
    const first = it.next();
    const h = await stub.subscribed;
    h.onData(sized(100, 1));
    h.onData(sized(100, 2));
    h.onData(sized(101, 3));
    expect(stub.unsubscribes()).toBeGreaterThan(0);
    expect(tagOf((await first).value)).toBe(1);
    expect(tagOf((await it.next()).value)).toBe(2);
    const r = await settle(it.next());
    expect(matchesOverflow(r.err, /301 bytes queue past the 300-byte cap/)).toBe(true);
  });

  test("a consumer that repeatedly falls behind and catches up under the cap never overflows", async () => {
    const stub = installStub("serverLogs");
    const { it } = await openStubStream("serverLogs", { maxFrameBytes: 100, maxQueuedBytes: 250 });
    const first = it.next();
    const h = await stub.subscribed;
    let pending: Promise<IteratorResult<unknown>> | null = first;
    const tags: number[] = [];
    for (let round = 0; round < 10; round++) {
      // Two events queue at once: a non-empty 200-byte backlog under the cap.
      h.onData(sized(100, round * 2));
      h.onData(sized(100, round * 2 + 1));
      const a = await settle(pending ?? it.next());
      pending = null;
      expect(a.err).toBeUndefined();
      tags.push(tagOf(a.value));
      const b = await settle(it.next());
      expect(b.err).toBeUndefined();
      tags.push(tagOf(b.value));
    }
    h.onComplete();
    expect((await settle(it.next())).done).toBe(true);
    expect(tags).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  test("an in-frame event into an empty queue is admitted even above maxQueuedBytes", async () => {
    const stub = installStub("serverLogs");
    const { it } = await openStubStream("serverLogs", { maxFrameBytes: 500, maxQueuedBytes: 100 });
    const first = it.next();
    const h = await stub.subscribed;
    h.onData(sized(400, 1));
    expect(tagOf((await first).value)).toBe(1);
    const second = it.next();
    h.onData(sized(400, 2));
    expect(tagOf((await second).value)).toBe(2);
    // A second event behind a queued one still trips the backlog cap.
    const third = it.next();
    h.onData(sized(400, 3));
    h.onData(sized(400, 4));
    expect(tagOf((await third).value)).toBe(3);
    const r = await settle(it.next());
    expect(matchesOverflow(r.err, /800 bytes queue past the 100-byte cap/)).toBe(true);
  });

  test("an overflow delivered synchronously inside subscribe() unsubscribes the returned handle", async () => {
    // An in-frame event queues first, so the first next() yields it without
    // reaching the generator's finally: only the post-subscribe check can
    // have released the producer by then.
    const stub = installStub("serverLogs", (h) => {
      h.onData(sized(50, 1));
      h.onData(sized(200, 2));
    });
    const { it } = await openStubStream("serverLogs", { maxFrameBytes: 100, maxQueuedBytes: 1000 });
    const first = await settle(it.next());
    expect(first.err).toBeUndefined();
    expect(tagOf(first.value)).toBe(1);
    expect(stub.unsubscribes()).toBeGreaterThan(0);
    const r = await settle(it.next());
    expect(matchesOverflow(r.err, /200-byte event exceeds the 100-byte frame cap/)).toBe(true);
  });

  test("it.return() mid-stream releases the remote producer", async () => {
    const stub = installStub("serverLogs");
    const { it } = await openStubStream("serverLogs", { maxFrameBytes: 100, maxQueuedBytes: 1000 });
    const first = it.next();
    const h = await stub.subscribed;
    h.onData(sized(50, 1));
    h.onData(sized(50, 2));
    expect(tagOf((await first).value)).toBe(1);
    expect(stub.unsubscribes()).toBe(0);
    await it.return?.();
    expect(stub.unsubscribes()).toBeGreaterThan(0);
  });

  test("a throw from a for-await body releases the remote producer", async () => {
    const stub = installStub("serverLogs");
    const { iterable } = await openStubStream("serverLogs", {
      maxFrameBytes: 100,
      maxQueuedBytes: 1000,
    });
    void stub.subscribed.then((h) => {
      h.onData(sized(50, 1));
      h.onData(sized(50, 2));
    });
    let caught: unknown;
    try {
      for await (const ev of iterable) {
        throw new Error(`consumer failed on ${String(tagOf(ev))}`);
      }
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toBe("consumer failed on 1");
    expect(stub.unsubscribes()).toBeGreaterThan(0);
  });

  test("events and errors after the stream ends are ignored", async () => {
    const stub = installStub("serverLogs");
    const { it } = await openStubStream("serverLogs", { maxFrameBytes: 100, maxQueuedBytes: 1000 });
    const first = it.next();
    const h = await stub.subscribed;
    h.onData(sized(50, 1));
    h.onComplete();
    h.onData(sized(50, 2));
    expect(tagOf((await first).value)).toBe(1);
    expect((await settle(it.next())).done).toBe(true);
  });

  test("the typed overflow wins over a later onError, and later events are ignored", async () => {
    const stub = installStub("serverLogs");
    const { it } = await openStubStream("serverLogs", { maxFrameBytes: 100, maxQueuedBytes: 1000 });
    const first = it.next();
    const h = await stub.subscribed;
    h.onData(sized(50, 1));
    h.onData(sized(101, 2));
    h.onError(new Error("late remote error"));
    h.onData(sized(50, 3));
    expect(tagOf((await first).value)).toBe(1);
    const r = await settle(it.next());
    expect(matchesOverflow(r.err, /101-byte event exceeds the 100-byte frame cap/)).toBe(true);
  });

  test("without streamLimits a subscription gets the tunnel's frame and backlog caps", async () => {
    expect(SUBSCRIPTION_STREAM_LIMITS.maxFrameBytes).toBe(TUNNEL_MAX_FRAME_BYTES);
    const stub = installStub("serverLogs");
    const { it } = await openStubStream("serverLogs", undefined);
    const first = it.next();
    const h = await stub.subscribed;
    // One full-frame event is admitted; reuse the object so the backlog
    // holds references rather than copies.
    const full = sized(TUNNEL_MAX_FRAME_BYTES, 1);
    h.onData(full);
    expect(tagOf((await first).value)).toBe(1);
    // Four full frames fill the backlog exactly; one more byte overflows.
    const next = it.next();
    for (let i = 0; i < 4; i++) h.onData(full);
    h.onData(sized(JSON.stringify({ t: 1, p: "" }).length, 1));
    expect(tagOf((await next).value)).toBe(1);
    for (let i = 0; i < 3; i++) expect(tagOf((await it.next()).value)).toBe(1);
    const queued = await settle(it.next());
    const cap = SUBSCRIPTION_STREAM_LIMITS.maxQueuedBytes;
    expect(
      matchesOverflow(
        queued.err,
        `${String(cap + JSON.stringify({ t: 1, p: "" }).length)} bytes queue past the ${String(cap)}-byte cap`,
      ),
    ).toBe(true);
  }, 30_000);

  test("without streamLimits one event above the tunnel frame cap overflows typed", async () => {
    const stub = installStub("serverLogs");
    const { it } = await openStubStream("serverLogs", undefined);
    const first = it.next();
    const h = await stub.subscribed;
    h.onData(sized(TUNNEL_MAX_FRAME_BYTES + 1, 1));
    const r = await settle(first);
    expect(
      matchesOverflow(
        r.err,
        `${String(TUNNEL_MAX_FRAME_BYTES + 1)}-byte event exceeds the ${String(TUNNEL_MAX_FRAME_BYTES)}-byte frame cap`,
      ),
    ).toBe(true);
  }, 30_000);

  test("without streamLimits a worker RPC stream gets the inference caps", async () => {
    const cap = INFERENCE_RPC_STREAM_LIMITS.maxFrameBytes;
    const stub = installStub("inferenceRpc.stream");
    const { it } = await openStubStream("inferenceRpc.stream", undefined);
    const first = it.next();
    const h = await stub.subscribed;
    h.onData(sized(cap, 1));
    expect(tagOf((await first).value)).toBe(1);
    const second = it.next();
    h.onData(sized(cap + 1, 2));
    const r = await settle(second);
    expect(
      matchesOverflow(
        r.err,
        `${String(cap + 1)}-byte event exceeds the ${String(cap)}-byte frame cap`,
      ),
    ).toBe(true);
  });
});
