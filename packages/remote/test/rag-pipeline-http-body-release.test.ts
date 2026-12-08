// Part of #367
import { afterEach, describe, expect, test } from "bun:test";

import type { FetcherContext, LogEvent, RawDoc } from "../src/rag/pipeline/types.js";

import * as http from "../src/rag/pipeline/fetchers/http.js";

type RouteHandler = (url: string, helpers: FetchStubHelpers) => Response;

interface FetchStubHelpers {
  tracked: (
    url: string,
    status: number,
    headers: Record<string, string>,
    cancelRejects?: boolean,
  ) => Response;
  html: (body: string) => Response;
  text: (body: string) => Response;
}

interface FetchStub {
  requestedUrls: string[];
  cancels: string[];
}

function installFetchStub(routes: Record<string, RouteHandler>): FetchStub {
  const requestedUrls: string[] = [];
  const cancels: string[] = [];
  const encoder = new TextEncoder();
  const helpers: FetchStubHelpers = {
    tracked(url, status, headers, cancelRejects = false) {
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c): void {
            c.enqueue(encoder.encode("x".repeat(1024)));
          },
          cancel(): Promise<void> | void {
            cancels.push(url);
            if (cancelRejects) return Promise.reject(new Error("cancel rejected"));
          },
        }),
        { status, headers },
      );
    },
    html(body) {
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    },
    text(body) {
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    },
  };

  globalThis.fetch = ((input: string | URL | Request): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);
    const handler = routes[url];
    if (handler === undefined) return Promise.resolve(new Response("not found", { status: 404 }));
    return Promise.resolve(handler(url, helpers));
  }) as typeof fetch;

  return { requestedUrls, cancels };
}

function makeContext(spec: Record<string, unknown>, logs: LogEvent[]): FetcherContext {
  return {
    spec,
    log: (event): void => {
      logs.push(event);
    },
    signal: new AbortController().signal,
    env: process.env,
  };
}

async function collectDocs(iterable: AsyncIterable<RawDoc>): Promise<RawDoc[]> {
  const docs: RawDoc[] = [];
  for await (const doc of iterable) docs.push(doc);
  return docs;
}

async function runCrawl(
  origin: string,
  extraSpec: Record<string, unknown> = {},
): Promise<{ docs: RawDoc[]; logs: LogEvent[] }> {
  const logs: LogEvent[] = [];
  const ctx = makeContext(
    {
      kind: "http",
      url: `${origin}/`,
      max_depth: 0,
      rate_limit_per_sec: 100,
      allow_private_targets: true,
      ...extraSpec,
    },
    logs,
  );
  const docs = await collectDocs(http.httpFetcher.fetch(ctx));
  return { docs, logs };
}

function hasWarn(logs: LogEvent[], predicate: (msg: string) => boolean): boolean {
  return logs.some((entry) => entry.level === "warn" && predicate(entry.msg));
}

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("httpFetcher response body release (#367)", () => {
  test("cancels a same-origin redirect hop body before yielding the landing page", async () => {
    const origin = "http://127.0.0.1:9";
    const root = `${origin}/`;
    const stub = installFetchStub({
      [root]: (url, helpers) => helpers.tracked(url, 302, { location: "/landing" }),
      [`${origin}/landing`]: (_url, helpers) =>
        helpers.html("<html><body>redirect landing content</body></html>"),
    });

    const { docs } = await runCrawl(origin, { ignore_robots: true });

    expect(stub.cancels).toContain(root);
    expect(docs).toHaveLength(1);
    expect(docs[0]?.content).toContain("redirect landing content");
  });

  test("cancels the body of a non-2xx start page", async () => {
    const origin = "http://127.0.0.1:9";
    const root = `${origin}/`;
    const stub = installFetchStub({
      [root]: (url, helpers) => helpers.tracked(url, 404, {}),
    });

    const { docs, logs } = await runCrawl(origin, { ignore_robots: true });

    expect(docs).toHaveLength(0);
    expect(hasWarn(logs, (msg) => msg.includes("http 404"))).toBe(true);
    expect(stub.cancels).toContain(root);
  });

  test("cancels the body of a non-ok robots.txt and still crawls permissively", async () => {
    const origin = "http://127.0.0.1:9";
    const robotsUrl = `${origin}/robots.txt`;
    const root = `${origin}/`;
    const stub = installFetchStub({
      [robotsUrl]: (url, helpers) => helpers.tracked(url, 404, {}),
      [root]: (_url, helpers) =>
        helpers.html("<html><body>page after missing robots</body></html>"),
    });

    const { docs } = await runCrawl(origin);

    expect(stub.cancels).toContain(robotsUrl);
    expect(docs).toHaveLength(1);
    expect(docs[0]?.content).toContain("page after missing robots");
  });

  test("cancels every redirect hop body when the redirect loop exceeds the hop cap", async () => {
    const origin = "http://127.0.0.1:9";
    const root = `${origin}/`;
    const routes: Record<string, RouteHandler> = {};
    const expectedHops = [root];
    for (let hop = 0; hop < 6; hop += 1) {
      const path = hop === 0 ? "/" : `/${String(hop)}`;
      const nextPath = `/${String(hop + 1)}`;
      routes[`${origin}${path}`] = (url, helpers): Response =>
        helpers.tracked(url, 302, { location: nextPath });
      if (hop > 0) expectedHops.push(`${origin}${path}`);
    }
    const stub = installFetchStub(routes);

    const { docs, logs } = await runCrawl(origin, { ignore_robots: true });

    expect(docs).toHaveLength(0);
    expect(hasWarn(logs, (msg) => msg.startsWith("fetch failed"))).toBe(true);
    expect(stub.requestedUrls).toEqual(expectedHops);
    expect(stub.cancels).toEqual(expectedHops);
  });

  test("cancels a redirect hop body before the SSRF guard refuses its private target", async () => {
    const publicOrigin = "http://docs.public.test";
    const root = `${publicOrigin}/`;
    const privateUrl = "http://169.254.169.254/x";
    const stub = installFetchStub({
      [root]: (url, helpers) => helpers.tracked(url, 302, { location: privateUrl }),
    });
    const logs: LogEvent[] = [];
    const ctx = makeContext(
      {
        kind: "http",
        url: root,
        max_depth: 0,
        rate_limit_per_sec: 100,
        ignore_robots: true,
        allow_private_targets: false,
      },
      logs,
    );
    const resolve = (host: string): Promise<string[]> =>
      host === "docs.public.test" ? Promise.resolve(["93.184.216.34"]) : Promise.resolve([]);

    const docs = await collectDocs(http.__crawlWithResolver(ctx, resolve));

    expect(docs).toHaveLength(0);
    expect(stub.requestedUrls).not.toContain(privateUrl);
    expect(stub.cancels).toContain(root);
    expect(hasWarn(logs, (msg) => msg.includes("SSRF guard blocked"))).toBe(true);
  });

  test("still yields the landing page when cancelling a redirect body rejects", async () => {
    const origin = "http://127.0.0.1:9";
    const root = `${origin}/`;
    installFetchStub({
      [root]: (url, helpers) => helpers.tracked(url, 302, { location: "/landing" }, true),
      [`${origin}/landing`]: (_url, helpers) =>
        helpers.html("<html><body>landing after rejected cancel</body></html>"),
    });

    const { docs } = await runCrawl(origin, { ignore_robots: true });

    expect(docs).toHaveLength(1);
    expect(docs[0]?.content).toContain("landing after rejected cancel");
  });

  test("still yields a complete 200 page with its full text", async () => {
    const origin = "http://127.0.0.1:9";
    const root = `${origin}/`;
    const body = "complete page text, read to the end";
    installFetchStub({
      [root]: (_url, helpers) => helpers.text(body),
    });

    const { docs } = await runCrawl(origin, { ignore_robots: true });

    expect(docs).toHaveLength(1);
    expect(docs[0]?.content).toBe(body);
  });
});
