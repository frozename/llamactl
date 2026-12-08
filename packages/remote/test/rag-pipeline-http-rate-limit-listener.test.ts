// Part of #367
import { afterEach, describe, expect, test } from "bun:test";

import type { FetcherContext, RawDoc } from "../src/rag/pipeline/types.js";

import { __crawlWithResolver, httpFetcher } from "../src/rag/pipeline/fetchers/http.js";

type RouteHandler = () => Response;

function installFetchStub(routes: Record<string, RouteHandler>): string[] {
  const requestedPathnames: string[] = [];

  globalThis.fetch = ((input: string | URL | Request): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(url).pathname;
    requestedPathnames.push(pathname);
    const handler = routes[pathname];
    if (handler === undefined) return Promise.resolve(new Response("not found", { status: 404 }));
    return Promise.resolve(handler());
  }) as typeof fetch;

  return requestedPathnames;
}

function html(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/html" },
  });
}

function page(content: string): string {
  return `<html><body>${content}</body></html>`;
}

type AbortListenerRef = NonNullable<Parameters<AbortSignal["addEventListener"]>[1]>;

interface AbortListenerEntry {
  ref: AbortListenerRef;
  once: boolean;
}

function spyAbortListeners(controller: AbortController): { live: () => number } {
  const signal = controller.signal;
  const entries: AbortListenerEntry[] = [];
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);

  signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    const [type, ref, options] = args;
    if (type === "abort") {
      entries.push({
        ref,
        once: typeof options === "object" && options.once === true,
      });
    }
    add(...args);
  }) as AbortSignal["addEventListener"];

  signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    const [type, ref] = args;
    if (type === "abort") {
      const index = entries.findIndex((entry) => entry.ref === ref);
      if (index >= 0) entries.splice(index, 1);
    }
    remove(...args);
  }) as AbortSignal["removeEventListener"];

  return {
    live: () => entries.filter((entry) => !(entry.once && signal.aborted)).length,
  };
}

interface RateLimitTimerSpy {
  /** Timers armed with a rate-limit-sized delay (1000..2000ms). */
  pending: ReturnType<typeof setTimeout>[];
  /** The subset of `pending` that was passed to clearTimeout. */
  cleared: ReturnType<typeof setTimeout>[];
  restore: () => void;
}

function spyRateLimitTimers(): RateLimitTimerSpy {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const spy: RateLimitTimerSpy = {
    pending: [],
    cleared: [],
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };

  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const timer = realSetTimeout(...args);
    const delay = args[1];
    if (typeof delay === "number" && delay >= 1000 && delay <= 2000) spy.pending.push(timer);
    return timer;
  }) as typeof setTimeout;

  globalThis.clearTimeout = ((timer?: Parameters<typeof clearTimeout>[0]) => {
    if (spy.pending.some((entry) => entry === timer))
      spy.cleared.push(timer as ReturnType<typeof setTimeout>);
    realClearTimeout(timer);
  }) as typeof clearTimeout;

  return spy;
}

function makeContext(spec: Record<string, unknown>, signal: AbortSignal): FetcherContext {
  return { spec, log: (): void => undefined, signal, env: process.env };
}

async function collectDocs(iterable: AsyncIterable<RawDoc>): Promise<RawDoc[]> {
  const docs: RawDoc[] = [];
  for await (const doc of iterable) docs.push(doc);
  return docs;
}

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("httpFetcher rate-limit abort listeners (#367)", () => {
  test("detaches the rate-limit abort listener after each delayed wait", async () => {
    const controller = new AbortController();
    const spy = spyAbortListeners(controller);
    const origin = "http://127.0.0.1:9";
    installFetchStub({
      "/": () =>
        html(
          '<html><body>root <a href="/a">a</a> <a href="/b">b</a> <a href="/c">c</a></body></html>',
        ),
      "/a": () => html(page("a")),
      "/b": () => html(page("b")),
      "/c": () => html(page("c")),
    });
    const ctx = makeContext(
      {
        kind: "http",
        url: `${origin}/`,
        max_depth: 1,
        ignore_robots: true,
        allow_private_targets: true,
        rate_limit_per_sec: 10,
      },
      controller.signal,
    );

    const docs = await collectDocs(httpFetcher.fetch(ctx));

    expect(docs).toHaveLength(4);
    expect(spy.live()).toBe(0);
  });

  test("an abort that lands before a delayed wait does not sleep the delay", async () => {
    const controller = new AbortController();
    let abortOnNextResolve = false;
    const requestedPathnames = installFetchStub({
      "/": () => {
        abortOnNextResolve = true;
        return html('<html><body>root <a href="/a">a</a></body></html>');
      },
      "/a": () => html(page("a")),
    });
    const resolve = (_host: string): Promise<string[]> => {
      if (abortOnNextResolve) {
        abortOnNextResolve = false;
        controller.abort();
      }
      return Promise.resolve(["93.184.216.34"]);
    };
    const ctx = makeContext(
      {
        kind: "http",
        url: "http://docs.example.test/",
        max_depth: 1,
        ignore_robots: true,
        allow_private_targets: false,
        rate_limit_per_sec: 0.5,
      },
      controller.signal,
    );

    const started = performance.now();
    const docs = await collectDocs(__crawlWithResolver(ctx, resolve));
    const elapsed = performance.now() - started;

    expect(docs).toHaveLength(1);
    expect(elapsed).toBeLessThan(1000);
    expect(requestedPathnames).not.toContain("/a");
  });

  test("an abort during a pending wait stops the crawl and retains no listener", async () => {
    const controller = new AbortController();
    const spy = spyAbortListeners(controller);
    const timers = spyRateLimitTimers();
    let armAbort = false;
    const requestedPathnames = installFetchStub({
      "/": () => {
        armAbort = true;
        return html('<html><body>root <a href="/a">a</a></body></html>');
      },
      "/a": () => html(page("a")),
    });
    const resolve = (_host: string): Promise<string[]> => {
      if (armAbort) {
        armAbort = false;
        setTimeout(() => {
          controller.abort();
        }, 20);
      }
      return Promise.resolve(["93.184.216.34"]);
    };
    const ctx = makeContext(
      {
        kind: "http",
        url: "http://docs.example.test/",
        max_depth: 1,
        ignore_robots: true,
        allow_private_targets: false,
        // A 2000ms interval: the wait before /a only ends early if the
        // abort listener wakes it.
        rate_limit_per_sec: 0.5,
      },
      controller.signal,
    );

    let docs: RawDoc[];
    let elapsed: number;
    try {
      const started = performance.now();
      docs = await collectDocs(__crawlWithResolver(ctx, resolve));
      elapsed = performance.now() - started;
    } finally {
      timers.restore();
    }

    expect(docs).toHaveLength(1);
    expect(elapsed).toBeLessThan(1000);
    expect(requestedPathnames).not.toContain("/a");
    expect(spy.live()).toBe(0);
    // The pending rate-limit timer is cleared on abort, not left to fire.
    expect(timers.pending).toHaveLength(1);
    expect(timers.cleared).toEqual(timers.pending);
  });
});
