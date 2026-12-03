// Issue frozename/llamactl#367 - a forwarded remote subscription whose client signal is already aborted never opens the remote stream
import * as trpcClientActual from "@trpc/client";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import {
  __resetDispatchClientCacheForTests,
  buildDispatchRouter,
} from "../../src/dispatch/router.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

// A stub remote client drives the router's callback bridge directly, so
// subscription setup and teardown are exact. mock.module is process-global
// and patches live bindings, so the mock delegates to the real client unless
// a test installed a stub, and afterAll re-registers the real exports. The
// copy leaves out `createTRPCClient`: a factory result that carries the real
// export under that key does not take effect in this bun.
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

interface Handlers {
  onData: (ev: unknown) => void;
  onError: (err: unknown) => void;
  onComplete: () => void;
}

interface StubStream {
  subscribed: Promise<Handlers>;
  subscribes: () => number;
  unsubscribes: () => number;
}

function installStub(path: string): StubStream {
  let subscribeCount = 0;
  let unsubscribeCount = 0;
  let resolve!: (handlers: Handlers) => void;
  const subscribed = new Promise<Handlers>((res) => {
    resolve = res;
  });
  stubClient = {
    [path]: {
      subscribe: (_input: unknown, handlers: Handlers): { unsubscribe: () => void } => {
        subscribeCount += 1;
        resolve(handlers);
        return {
          unsubscribe: (): void => {
            unsubscribeCount += 1;
          },
        };
      },
    },
  };
  return {
    subscribed,
    subscribes: () => subscribeCount,
    unsubscribes: () => unsubscribeCount,
  };
}

let previousConfig: string | undefined;
const tmpDirs: string[] = [];
const iterators: AsyncIterator<unknown>[] = [];

function writeKubeconfig(): void {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-remote-subscription-preaborted-"));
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
            { name: "remote1", endpoint: "http://127.0.0.1:1", kind: "agent" },
          ],
        },
      ],
      users: [{ name: "me", token: `tok-${"x".repeat(24)}` }],
    }),
  );
  process.env["LLAMACTL_CONFIG"] = configPath;
}

afterAll(() => {
  void mock.module("@trpc/client", () => ({
    ...trpcClientRest,
    createTRPCClient: realCreateTRPCClient,
  }));
});

beforeEach(() => {
  previousConfig = process.env["LLAMACTL_CONFIG"];
  __resetDispatchClientCacheForTests();
  writeKubeconfig();
});

afterEach(() => {
  for (const it of iterators.splice(0)) {
    try {
      // A RED iterator can be parked behind a never-settling next(); queueing
      // return() is the only teardown that cannot wait on that next().
      void it.return?.().catch((): undefined => undefined);
    } catch {
      // best effort
    }
  }
  if (previousConfig === undefined) Reflect.deleteProperty(process.env, "LLAMACTL_CONFIG");
  else process.env["LLAMACTL_CONFIG"] = previousConfig;
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  stubClient = null;
  __resetDispatchClientCacheForTests();
});

interface ServerLogsCaller {
  serverLogs: (input: { workload: string }) => Promise<AsyncIterable<unknown>>;
}

function buildRouter(): ReturnType<typeof buildDispatchRouter> {
  return buildDispatchRouter({
    fetchFactory: () => fetch,
    nodeFromCtx: () => null,
    onUnresolvable: "error",
    localCallerFactory: () => {
      throw new Error("local path must not run");
    },
    streamLimits: { maxFrameBytes: 1000, maxQueuedBytes: 10000 },
  });
}

async function openStream(
  signal: AbortSignal,
): Promise<{ iterable: AsyncIterable<unknown>; it: AsyncIterator<unknown> }> {
  const router = buildRouter();
  const caller = router.createCaller({ node: null }, { signal }) as unknown as ServerLogsCaller;
  const iterable = await caller.serverLogs({ workload: "w" });
  const it = iterable[Symbol.asyncIterator]();
  iterators.push(it);
  return { iterable, it };
}

async function openPreAbortedStream(): Promise<AsyncIterator<unknown>> {
  const controller = new AbortController();
  controller.abort();
  const { it } = await openStream(controller.signal);
  return it;
}

async function race(
  promise: Promise<IteratorResult<unknown>>,
  ms = 200,
): Promise<IteratorResult<unknown> | "pending"> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<"pending">((resolve) => {
    timeout = setTimeout(() => {
      resolve("pending");
    }, ms);
  });
  try {
    return await Promise.race([promise, pending]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

describe("dispatch router remote subscription with a pre-aborted client signal", () => {
  test("a pre-aborted client signal ends the forwarded stream without waiting on the remote", async () => {
    installStub("serverLogs");
    const it = await openPreAbortedStream();
    expect(await race(it.next())).toEqual({ value: undefined, done: true });
  });

  test("a pre-aborted client signal never opens the remote subscription", async () => {
    const stub = installStub("serverLogs");
    const it = await openPreAbortedStream();
    await race(it.next());
    expect(stub.subscribes()).toBe(0);
  });

  test("a pre-aborted client signal leaves no remote handle to release", async () => {
    const stub = installStub("serverLogs");
    const it = await openPreAbortedStream();
    await race(it.next());
    expect(stub.subscribes() - stub.unsubscribes()).toBe(0);
  });

  test("an abort after the remote subscription opens ends the stream and releases it", async () => {
    const stub = installStub("serverLogs");
    const controller = new AbortController();
    const { it } = await openStream(controller.signal);
    const first = it.next();
    await stub.subscribed;
    controller.abort();
    expect(await race(first)).toEqual({ value: undefined, done: true });
    expect(stub.unsubscribes()).toBeGreaterThan(0);
  });
});
