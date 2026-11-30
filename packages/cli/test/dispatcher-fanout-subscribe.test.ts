import type { Config, NodeClient } from "@llamactl/remote";

import { afterEach, describe, expect, test } from "bun:test";

import {
  __resetTestSeams,
  __setTestSeams,
  EMPTY_GLOBALS,
  fanOut,
  isFanOut,
  listContextNodes,
  matchDoneEvent,
  subscribeRemote,
} from "../src/dispatcher.js";

/**
 * #335 batch 103 — pin the fan-out + subscription half of the dispatcher:
 * `--node all` matching, kubeconfig-order rows, per-node error mapping, the
 * tunnelPreferred misconfiguration row, and `subscribeRemote`'s last-done-wins
 * + signal-listener cleanup. Every node here uses the `inproc://local`
 * sentinel endpoint, so `getNodeClientByName` builds an in-process caller and
 * no socket is opened; the config never touches disk and `env` is always the
 * explicit `{}` so nothing reads process.env or ~/.llamactl.
 */

/** Matches `LOCAL_NODE_ENDPOINT` in @llamactl/core — in-process dispatch. */
const LOCAL_ENDPOINT = "inproc://local";

type ClusterNodeEntry = Config["clusters"][number]["nodes"][number];

type Handlers = Parameters<Parameters<typeof subscribeRemote>[0]["subscribe"]>[0];

function localNode(name: string): ClusterNodeEntry {
  return { name, endpoint: LOCAL_ENDPOINT };
}

/**
 * One in-memory kubeconfig: context `default` → cluster `home` (alpha, beta,
 * gamma), context `lab` → cluster `lab-cluster` (delta), context `orphan` →
 * a cluster that does not exist. `withEdge` adds a tunnelPreferred node whose
 * context has no `tunnelCentralUrl`.
 */
function fixture(options: { withEdge?: boolean } = {}): Config {
  const nodes: ClusterNodeEntry[] = [localNode("alpha"), localNode("beta"), localNode("gamma")];
  if (options.withEdge === true) {
    nodes.push({
      name: "edge",
      endpoint: "https://edge.lan:7843",
      kind: "agent",
      tunnelPreferred: true,
    });
  }
  return {
    apiVersion: "llamactl/v1",
    kind: "Config",
    currentContext: "default",
    contexts: [
      { name: "default", cluster: "home", user: "me", defaultNode: "alpha" },
      { name: "lab", cluster: "lab-cluster", user: "me", defaultNode: "delta" },
      { name: "orphan", cluster: "absent-cluster", user: "me", defaultNode: "alpha" },
    ],
    clusters: [
      { name: "home", nodes },
      { name: "lab-cluster", nodes: [localNode("delta")] },
    ],
    users: [{ name: "me", token: "t" }],
  };
}

const FAN_OUT_GLOBALS = { ...EMPTY_GLOBALS, nodeName: "all" };

/** A promise plus its resolving handle — completion order is set by the test. */
interface Gate {
  promise: Promise<string>;
  resolve: (value: string) => void;
}

function gate(): Gate {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((res): void => {
    resolve = res;
  });
  return { promise, resolve };
}

type SignalListener = () => void;

function listenersFor(signal: NodeJS.Signals): SignalListener[] {
  return [...process.listeners(signal)] as SignalListener[];
}

function signalBaseline(): { int: number; term: number } {
  return { int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") };
}

function requireHandlers(handlers: Handlers | undefined): Handlers {
  if (!handlers) throw new Error("subscribe handlers were never captured");
  return handlers;
}

/** Captures the handlers `subscribeRemote` builds and counts unsubscribe(). */
function harness(): {
  subscribe: (handlers: Handlers) => { unsubscribe: () => void };
  captured: () => Handlers;
  unsubscribeCalls: () => number;
} {
  let handlers: Handlers | undefined;
  let calls = 0;
  return {
    subscribe: (h: Handlers): { unsubscribe: () => void } => {
      handlers = h;
      return {
        unsubscribe: (): void => {
          calls += 1;
        },
      };
    },
    captured: (): Handlers => requireHandlers(handlers),
    unsubscribeCalls: (): number => calls,
  };
}

/** Collects what `subscribeRemote` forwards through `onEvent`. */
function eventSink(): { onEvent: (event: unknown) => void; received: () => unknown[] } {
  const received: unknown[] = [];
  return {
    onEvent: (event: unknown): void => {
      received.push(event);
    },
    received: (): unknown[] => received,
  };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the subscription to reject");
}

describe("isFanOut", () => {
  test("only the exact sentinel 'all' fans out", () => {
    expect(isFanOut({ ...EMPTY_GLOBALS, nodeName: "all" })).toBe(true);
    expect(isFanOut(EMPTY_GLOBALS)).toBe(false);
    expect(isFanOut({ ...EMPTY_GLOBALS, nodeName: "local" })).toBe(false);
    expect(isFanOut({ ...EMPTY_GLOBALS, nodeName: "ALL" })).toBe(false);
    expect(isFanOut({ ...EMPTY_GLOBALS, nodeName: "all-nodes" })).toBe(false);
  });
});

describe("listContextNodes", () => {
  afterEach(() => {
    __resetTestSeams();
  });

  test("current context lists nodes in kubeconfig order", () => {
    __setTestSeams({ config: fixture() });
    expect(listContextNodes(EMPTY_GLOBALS, {})).toEqual(["alpha", "beta", "gamma"]);
  });

  test("--context overrides currentContext", () => {
    __setTestSeams({ config: fixture() });
    expect(listContextNodes({ ...EMPTY_GLOBALS, contextName: "lab" }, {})).toEqual(["delta"]);
  });

  test("unknown context lists nothing", () => {
    __setTestSeams({ config: fixture() });
    expect(listContextNodes({ ...EMPTY_GLOBALS, contextName: "missing" }, {})).toEqual([]);
  });

  test("context whose cluster is absent lists nothing", () => {
    __setTestSeams({ config: fixture() });
    expect(listContextNodes({ ...EMPTY_GLOBALS, contextName: "orphan" }, {})).toEqual([]);
  });
});

describe("fanOut", () => {
  afterEach(() => {
    __resetTestSeams();
  });

  test("rows follow kubeconfig order and per-node throws become error rows", async () => {
    __setTestSeams({ config: fixture() });
    const gates = new Map<string, Gate>([
      ["alpha", gate()],
      ["gamma", gate()],
    ]);
    const seen: { client: NodeClient; name: string }[] = [];
    const perNode = async (client: NodeClient, name: string): Promise<string> => {
      seen.push({ client, name });
      if (name === "beta") throw new Error("boom");
      const settled = gates.get(name);
      if (!settled) throw new Error(`no gate prepared for ${name}`);
      return await settled.promise;
    };

    const rowsPromise = fanOut(perNode, FAN_OUT_GLOBALS, {});
    // Completion order (beta fails first, then gamma, then alpha) is
    // deliberately nothing like the kubeconfig order.
    const gamma = gates.get("gamma");
    const alpha = gates.get("alpha");
    if (!gamma || !alpha) throw new Error("both surviving nodes need a gate");
    gamma.resolve("gamma-ok");
    alpha.resolve("alpha-ok");

    expect(await rowsPromise).toEqual([
      { node: "alpha", ok: true, data: "alpha-ok" },
      { node: "beta", ok: false, error: "boom" },
      { node: "gamma", ok: true, data: "gamma-ok" },
    ]);
    expect(seen.map((entry) => entry.name)).toEqual(["alpha", "beta", "gamma"]);
    for (const entry of seen) {
      expect(typeof entry.client).toBe("object");
      expect(entry.client).not.toBeNull();
    }
  });

  test("unknown context yields no rows and calls nothing", async () => {
    __setTestSeams({ config: fixture() });
    let calls = 0;
    const perNode = (): Promise<string> => {
      calls += 1;
      return Promise.resolve("never");
    };
    const globals = { ...FAN_OUT_GLOBALS, contextName: "missing" };
    expect(await fanOut(perNode, globals, {})).toEqual([]);
    expect(calls).toBe(0);
  });

  test("tunnelPreferred without tunnelCentralUrl is one failed row, not a crash", async () => {
    __setTestSeams({ config: fixture({ withEdge: true }) });
    const seen: string[] = [];
    // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the fan-out callback.
    const perNode = async (_client: NodeClient, name: string): Promise<string> => {
      seen.push(name);
      return `${name}-ok`;
    };

    const rows = await fanOut(perNode, FAN_OUT_GLOBALS, {});
    expect(rows.map((row) => row.node)).toEqual(["alpha", "beta", "gamma", "edge"]);
    expect(rows.map((row) => row.ok)).toEqual([true, true, true, false]);
    const edge = rows[3];
    expect(edge?.error).toMatch(/tunnelPreferred=true/);
    expect(edge?.error).toMatch(/no tunnelCentralUrl/);
    expect(seen).toEqual(["alpha", "beta", "gamma"]);
  });
});

describe("matchDoneEvent", () => {
  test("unwraps only the exact done type", () => {
    const done = matchDoneEvent<{ x: number }>("done");
    const payload = { x: 1 };
    expect(done({ type: "done", result: payload })).toEqual(payload);
    expect(done({ type: "progress" })).toBeNull();
    expect(done({ type: "done-candidate", result: 1 })).toBeNull();
    expect(done(null)).toBeNull();
    expect(done(42)).toBeNull();
    expect(done("done")).toBeNull();
    expect(done(undefined)).toBeNull();
  });
});

describe("subscribeRemote", () => {
  const progress1 = { type: "progress", pct: 25 };
  const progress2 = { type: "progress", pct: 75 };
  const doneA = { type: "done", result: "A" };
  const doneB = { type: "done", result: "B" };

  test("the last done event wins and only non-done events forward", async () => {
    const baseline = signalBaseline();
    const stream = harness();
    const events = eventSink();
    const promise = subscribeRemote({
      subscribe: stream.subscribe,
      onEvent: events.onEvent,
      extractDone: matchDoneEvent<string>("done"),
    });
    expect(process.listenerCount("SIGINT")).toBe(baseline.int + 1);
    expect(process.listenerCount("SIGTERM")).toBe(baseline.term + 1);

    const handlers = stream.captured();
    handlers.onData(progress1);
    handlers.onData(doneA);
    handlers.onData(progress2);
    handlers.onData(doneB);
    handlers.onComplete();

    expect(await promise).toBe("B");
    expect(events.received()).toEqual([progress1, progress2]);
    expect(stream.unsubscribeCalls()).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(baseline.int);
    expect(process.listenerCount("SIGTERM")).toBe(baseline.term);
  });

  test("completion without a done event rejects", async () => {
    const baseline = signalBaseline();
    const stream = harness();
    const events = eventSink();
    const promise = subscribeRemote({
      subscribe: stream.subscribe,
      onEvent: events.onEvent,
      extractDone: matchDoneEvent<string>("done"),
    });
    const handlers = stream.captured();
    handlers.onData(progress1);
    handlers.onComplete();

    const error = await rejection(promise);
    expect(error.message).toBe("remote subscription completed without a done event");
    expect(events.received()).toEqual([progress1]);
    expect(stream.unsubscribeCalls()).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(baseline.int);
    expect(process.listenerCount("SIGTERM")).toBe(baseline.term);
  });

  test("onError wins over a later onComplete", async () => {
    const baseline = signalBaseline();
    const stream = harness();
    const events = eventSink();
    const promise = subscribeRemote({
      subscribe: stream.subscribe,
      onEvent: events.onEvent,
      extractDone: matchDoneEvent<string>("done"),
    });
    const handlers = stream.captured();
    handlers.onError("kaput");
    handlers.onComplete();

    const error = await rejection(promise);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("kaput");
    expect(events.received()).toEqual([]);
    expect(process.listenerCount("SIGINT")).toBe(baseline.int);
    expect(process.listenerCount("SIGTERM")).toBe(baseline.term);
  });

  test("onError with an Error instance rejects with that same instance", async () => {
    const baseline = signalBaseline();
    const stream = harness();
    const failure = new Error("agent stream died");
    const events = eventSink();
    const promise = subscribeRemote({
      subscribe: stream.subscribe,
      onEvent: events.onEvent,
      extractDone: matchDoneEvent<string>("done"),
    });
    const handlers = stream.captured();
    handlers.onError(failure);
    handlers.onComplete();

    expect(await rejection(promise)).toBe(failure);
    expect(events.received()).toEqual([]);
    expect(process.listenerCount("SIGINT")).toBe(baseline.int);
    expect(process.listenerCount("SIGTERM")).toBe(baseline.term);
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    test(`a ${signal} aborts the subscription and unsubscribes once`, async () => {
      const baseline = signalBaseline();
      const before = listenersFor(signal);
      const stream = harness();
      const events = eventSink();
      const promise = subscribeRemote({
        subscribe: stream.subscribe,
        onEvent: events.onEvent,
        extractDone: matchDoneEvent<string>("done"),
      });

      // Invoke the one listener this call added directly rather than raising
      // a real signal, which would tear down the test process.
      const added = listenersFor(signal).filter((fn) => !before.includes(fn));
      expect(added).toHaveLength(1);
      const abort = added[0];
      if (!abort) throw new Error(`no ${signal} listener was registered`);
      abort();
      const handlers = stream.captured();
      handlers.onComplete();
      handlers.onData(doneA);

      const error = await rejection(promise);
      expect(error.message).toBe("aborted");
      expect(stream.unsubscribeCalls()).toBe(1);
      expect(events.received()).toEqual([]);
      expect(process.listenerCount("SIGINT")).toBe(baseline.int);
      expect(process.listenerCount("SIGTERM")).toBe(baseline.term);
      expect(listenersFor(signal)).toHaveLength(before.length);
    });
  }
});
