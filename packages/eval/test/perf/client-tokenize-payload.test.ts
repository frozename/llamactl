/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects/resolves matchers are typed as void. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { EvalProvenance, MetricValue, PerfRunRow } from "../../src/matrix/types.js";
import type { PerfEngineClient } from "../../src/perf/client.js";

import { listPerfRuns } from "../../src/matrix/store.js";
import { createHttpPerfEngineClient } from "../../src/perf/client.js";
import { runPerfSuite } from "../../src/perf/runner.js";
import { createManualClock } from "./fake-engine.js";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const PROVENANCE: EvalProvenance = {
  engine: "llamacpp",
  engine_version: "b1-mtp",
  engine_commit: "0123abcd",
  binary_sha256: "ab".repeat(32),
  gguf_sha256: "cd".repeat(32),
  hf_revision: "main@deadbeef",
  quant: "Q4_K_M",
  ctx: null,
  flags: [],
  host: "test-host",
  unavailable: { ctx: "not declared in this test" },
};

const PREFILL_METRICS = [
  "prefill_4k_tps",
  "prefill_16k_tps",
  "prefill_32k_tps",
  "prefill_64k_tps",
] as const;

function metricOf(rows: PerfRunRow[], name: string): MetricValue {
  const row = rows.find((r) => r.metric_name === name);
  if (row === undefined) throw new Error(`missing perf metric ${name}`);
  return row.metric;
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function createTokenizeClient(opts: {
  body: string;
  contentType?: string;
  tokenizePath?: string;
}): PerfEngineClient {
  const tokenizePath = opts.tokenizePath ?? "/tokenize";
  const fetchImpl: FetchLike = (input, init) => {
    const url = requestUrl(input);
    if (init?.method === "POST" && url === `http://engine.test${tokenizePath}`) {
      return Promise.resolve(
        new Response(opts.body, {
          status: 200,
          headers: { "content-type": opts.contentType ?? "application/json" },
        }),
      );
    }
    return Promise.reject(new Error(`unexpected engine request: ${url}`));
  };
  return createHttpPerfEngineClient("http://engine.test", {
    clock: createManualClock(0),
    fetchImpl: fetchImpl as typeof fetch,
    tokenizePath,
  });
}

describe("#521 tokenize payload diagnostics", () => {
  test("rejects numeric tokens with the token value and the with_pieces cause", async () => {
    const client = createTokenizeClient({ body: JSON.stringify({ tokens: [17, 42] }) });

    await expect(client.tokenize("x")).rejects.toThrow(
      "tokenize at /tokenize returned token 0 as 17, not an {id, piece} record; the engine must honour with_pieces",
    );
  });

  test("rejects a JSON object with no tokens array", async () => {
    const client = createTokenizeClient({ body: JSON.stringify({ error: "busy" }) });

    await expect(client.tokenize("x")).rejects.toThrow(
      "tokenize at /tokenize returned no tokens array",
    );
  });

  test("rejects a token record whose piece is absent", async () => {
    const client = createTokenizeClient({
      body: JSON.stringify({ tokens: [{ id: 1, piece: "a" }, { id: 2 }] }),
    });

    await expect(client.tokenize("x")).rejects.toThrow(
      "tokenize at /tokenize returned token 1 with id 2 and piece absent; each token needs a numeric id and a string piece",
    );
  });

  test("rejects a token record whose id is not numeric", async () => {
    const client = createTokenizeClient({
      body: JSON.stringify({ tokens: [{ id: "7", piece: "a" }] }),
    });

    await expect(client.tokenize("x")).rejects.toThrow(
      'tokenize at /tokenize returned token 0 with id "7" and piece "a"; each token needs a numeric id and a string piece',
    );
  });

  test("rejects a non-JSON success body with the payload prefix", async () => {
    const client = createTokenizeClient({ body: "<html>oops</html>", contentType: "text/html" });

    await expect(client.tokenize("x")).rejects.toThrow(
      /^tokenize at \/tokenize returned a non-JSON body: /,
    );
  });

  test("names a custom tokenize path in payload diagnostics", async () => {
    const client = createTokenizeClient({
      body: JSON.stringify({ tokens: [17, 42] }),
      tokenizePath: "/extras/tokenize",
    });

    await expect(client.tokenize("x")).rejects.toThrow(
      "tokenize at /extras/tokenize returned token 0 as 17, not an {id, piece} record; the engine must honour with_pieces",
    );
  });

  test("names a custom tokenize path when the tokens array is missing", async () => {
    const client = createTokenizeClient({
      body: JSON.stringify({ error: "busy" }),
      tokenizePath: "/extras/tokenize",
    });

    await expect(client.tokenize("x")).rejects.toThrow(
      "tokenize at /extras/tokenize returned no tokens array",
    );
  });

  test("names a custom tokenize path when a token record is malformed", async () => {
    const client = createTokenizeClient({
      body: JSON.stringify({ tokens: [{ id: "7", piece: "a" }] }),
      tokenizePath: "/extras/tokenize",
    });

    await expect(client.tokenize("x")).rejects.toThrow(
      'tokenize at /extras/tokenize returned token 0 with id "7" and piece "a"; each token needs a numeric id and a string piece',
    );
  });

  test("names a custom tokenize path when the success body is not JSON", async () => {
    const client = createTokenizeClient({
      body: "<html>oops</html>",
      contentType: "text/html",
      tokenizePath: "/extras/tokenize",
    });

    await expect(client.tokenize("x")).rejects.toThrow(
      /^tokenize at \/extras\/tokenize returned a non-JSON body: /,
    );
  });

  test("resolves valid token records unchanged", async () => {
    const client = createTokenizeClient({
      body: JSON.stringify({
        tokens: [
          { id: 1, piece: "a" },
          { id: 2, piece: "b" },
        ],
      }),
    });

    await expect(client.tokenize("x")).resolves.toEqual([
      { id: 1, piece: "a" },
      { id: 2, piece: "b" },
    ]);
  });

  test("keeps non-OK tokenize responses on the HTTP error path", async () => {
    const fetchImpl: FetchLike = (input, init) => {
      const url = requestUrl(input);
      if (init?.method === "POST" && url === "http://engine.test/tokenize") {
        return Promise.resolve(new Response("missing", { status: 404 }));
      }
      return Promise.reject(new Error(`unexpected engine request: ${url}`));
    };
    const client = createHttpPerfEngineClient("http://engine.test", {
      clock: createManualClock(0),
      fetchImpl: fetchImpl as typeof fetch,
    });

    await expect(client.tokenize("x")).rejects.toThrow("tokenize HTTP 404 at /tokenize");
  });
});

describe("#521 perf prefill records tokenize payload causes", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  test("records the exact numeric-token diagnostic on every prefill metric", async () => {
    const fetchImpl: FetchLike = (input, init) => {
      const url = requestUrl(input);
      if (init?.method === "POST" && url === "http://engine.test/tokenize") {
        return Promise.resolve(
          new Response(JSON.stringify({ tokens: [17, 42] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response("unavailable", { status: 503 }));
    };
    const client = createHttpPerfEngineClient("http://engine.test", {
      clock: createManualClock(0),
      fetchImpl: fetchImpl as typeof fetch,
    });

    await runPerfSuite(db, {
      run_id: "run-tokenize-payload",
      model_name: "m",
      provenance: PROVENANCE,
      client,
      clock: createManualClock(0),
      slots: null,
      ctx: 131072,
      decodeTokens: 16,
      concurrencyPromptWords: 8,
      loadReason: "load not measured in this test",
      started_at: "2026-11-28T00:00:00.000Z",
      host_machine: "test-host",
    });
    const rows = listPerfRuns(db, { run_id: "run-tokenize-payload" });

    for (const name of PREFILL_METRICS) {
      expect(metricOf(rows, name), name).toEqual({
        value: null,
        status: "unavailable",
        reason: `${name} failed: tokenize at /tokenize returned token 0 as 17, not an {id, piece} record; the engine must honour with_pieces`,
      });
    }
  });
});
