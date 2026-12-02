// Part of #367
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { FetcherContext, LogEvent, RawDoc } from "../src/rag/pipeline/types.js";

import * as http from "../src/rag/pipeline/fetchers/http.js";

const PAGE_CAP = 8 * 1024 * 1024;
const ROBOTS_CAP = 512 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

interface FakeServer {
  origin: string;
  calls: string[];
  stop: () => Promise<void>;
}

type PageHandler = () => Response;

interface ServerOptions {
  robots?: string | null;
  pages: Record<string, PageHandler>;
}

async function startFakeSite(opts: ServerOptions): Promise<FakeServer> {
  await Promise.resolve();
  const calls: string[] = [];

  const server = (
    Bun as unknown as {
      serve: (o: unknown) => {
        hostname: string;
        port: number;
        stop: (force?: boolean) => Promise<void>;
      };
    }
  ).serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req: Request) {
      const url = new URL(req.url);
      calls.push(url.pathname);
      if (url.pathname === "/robots.txt") {
        if (opts.robots === null) {
          return new Response("not found", { status: 404 });
        }
        return new Response(opts.robots ?? "", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      const page = opts.pages[url.pathname];
      if (!page) return new Response("not found", { status: 404 });
      return page();
    },
  });

  return {
    origin: `http://127.0.0.1:${String(server.port)}`,
    calls,
    stop: async (): Promise<void> => {
      await server.stop(true);
    },
  };
}

async function runCrawl(origin: string): Promise<{ docs: RawDoc[]; logs: LogEvent[] }> {
  const logs: LogEvent[] = [];
  const ctx: FetcherContext = {
    spec: {
      kind: "http",
      url: `${origin}/`,
      max_depth: 1,
      rate_limit_per_sec: 100,
      allow_private_targets: true,
    },
    log: (e) => logs.push(e),
    signal: new AbortController().signal,
    env: process.env,
  };
  const docs: RawDoc[] = [];
  for await (const doc of http.httpFetcher.fetch(ctx)) docs.push(doc);
  return { docs, logs };
}

function htmlResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html" },
  });
}

function linkedRootHtml(): string {
  return '<html><body><a href="/big">big</a><a href="/small">small</a></body></html>';
}

function streamedAscii(totalBytes: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller): void {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(STREAM_CHUNK_BYTES, totalBytes - sent);
      controller.enqueue(new Uint8Array(size).fill(97));
      sent += size;
      if (sent >= totalBytes) controller.close();
    },
  });
}

function expectBigSkipped(docs: RawDoc[], logs: LogEvent[], origin: string): void {
  expect(docs.map((doc) => doc.id)).toEqual([`${origin}/`, `${origin}/small`]);
  expect(logs.some((entry) => entry.level === "warn" && entry.msg.includes(`${origin}/big`))).toBe(
    true,
  );
}

let srv: FakeServer | null = null;

beforeEach(() => {
  srv = null;
});

afterEach(async () => {
  if (srv) await srv.stop();
  srv = null;
});

describe("httpFetcher body caps (#367)", () => {
  test("a streamed page past the page cap is skipped with a warning and the crawl continues", async () => {
    srv = await startFakeSite({
      robots: null,
      pages: {
        "/": () => htmlResponse(linkedRootHtml()),
        "/big": () =>
          new Response(streamedAscii(PAGE_CAP + 256 * 1024), {
            headers: { "content-type": "text/plain" },
          }),
        "/small": () => htmlResponse("<html><body>small</body></html>"),
      },
    });
    const origin = srv.origin;

    const { docs, logs } = await runCrawl(origin);

    expectBigSkipped(docs, logs, origin);
  });

  test("a page declaring a content-length past the page cap is skipped", async () => {
    srv = await startFakeSite({
      robots: null,
      pages: {
        "/": () => htmlResponse(linkedRootHtml()),
        "/big": () =>
          new Response(new Uint8Array(PAGE_CAP + 1).fill(97), {
            headers: { "content-type": "text/plain" },
          }),
        "/small": () => htmlResponse("<html><body>small</body></html>"),
      },
    });
    const origin = srv.origin;

    const { docs, logs } = await runCrawl(origin);

    expectBigSkipped(docs, logs, origin);
  });

  test("a page exactly at the page cap is yielded", async () => {
    const body = "a".repeat(PAGE_CAP);
    srv = await startFakeSite({
      robots: null,
      pages: {
        "/": () => htmlResponse('<html><body><a href="/big">big</a></body></html>'),
        "/big": () =>
          new Response(body, {
            headers: { "content-type": "text/plain" },
          }),
      },
    });
    const origin = srv.origin;

    const { docs } = await runCrawl(origin);

    const big = docs.find((doc) => doc.id === `${origin}/big`);
    expect(big).toBeDefined();
    expect(big?.content.length).toBe(PAGE_CAP);
  });

  test("robots.txt is parsed only up to its cap and a truncated partial last line is ignored", async () => {
    const head = "User-agent: *\nDisallow: /early\n";
    const pad =
      "Allow: /" + "x".repeat(ROBOTS_CAP - 13 - head.length - "Allow: /".length - 1) + "\n";
    const robots = head + pad + "Disallow: /late-page\n";
    expect((head + pad).length).toBe(ROBOTS_CAP - 13);

    srv = await startFakeSite({
      robots,
      pages: {
        "/": () =>
          htmlResponse(
            '<html><body><a href="/early">early</a><a href="/late-page">late</a></body></html>',
          ),
        "/early": () => htmlResponse("<html><body>early</body></html>"),
        "/late-page": () => htmlResponse("<html><body>late</body></html>"),
      },
    });
    const origin = srv.origin;

    const { docs } = await runCrawl(origin);
    const ids = docs.map((doc) => doc.id);

    expect(ids).toContain(`${origin}/late-page`);
    expect(ids).not.toContain(`${origin}/early`);
    expect(srv.calls).not.toContain("/early");
  });

  test("the exported body caps are pinned to their required values", () => {
    const pageCap =
      "RAG_HTTP_PAGE_MAX_BODY_BYTES" in http ? http.RAG_HTTP_PAGE_MAX_BODY_BYTES : undefined;
    const robotsCap =
      "RAG_HTTP_ROBOTS_MAX_BODY_BYTES" in http ? http.RAG_HTTP_ROBOTS_MAX_BODY_BYTES : undefined;

    expect(pageCap).toBe(PAGE_CAP);
    expect(robotsCap).toBe(ROBOTS_CAP);
  });
});
