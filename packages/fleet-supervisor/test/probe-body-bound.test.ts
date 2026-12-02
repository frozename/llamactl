import { describe, expect, test } from "bun:test";

import * as collector from "../src/engine-throughput-collector.js";
import * as slotProgress from "../src/slot-progress.js";
import * as workloadProbe from "../src/workload-probe.js";

const ENDPOINT = "http://127.0.0.1:8090";
const TARGET = {
  name: "probe-target",
  endpoint: ENDPOINT,
  kind: "ModelHost",
} as const;

interface StreamStats {
  pulledBytes: number;
  cancelled: boolean;
  drained: boolean;
}

function requestUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

function makeFetchStub(handle: (url: string) => Response): typeof globalThis.fetch {
  return Object.assign(
    (input: string | URL | Request): Promise<Response> =>
      Promise.resolve(handle(requestUrl(input))),
    { preconnect: (): void => undefined },
  );
}

function assertBodySize(body: string, totalBytes: number): string {
  if (body.length !== totalBytes) {
    throw new Error(`body is ${String(body.length)} bytes, expected ${String(totalBytes)} bytes`);
  }
  return body;
}

function paddedModelsBody(totalBytes: number): string {
  const prefix = '{"data":[{"id":"m"}],"pad":"';
  const suffix = '"}';
  const padLength = totalBytes - prefix.length - suffix.length;
  if (padLength < 0) {
    throw new Error(`models prefix exceeds ${String(totalBytes)} bytes`);
  }
  return assertBodySize(`${prefix}${"a".repeat(padLength)}${suffix}`, totalBytes);
}

function paddedSlotsBody(totalBytes: number): string {
  const prefix = '[{"id":0,"is_processing":false}]';
  const padLength = totalBytes - prefix.length;
  if (padLength < 0) {
    throw new Error(`slots prefix exceeds ${String(totalBytes)} bytes`);
  }
  return assertBodySize(`${prefix}${" ".repeat(padLength)}`, totalBytes);
}

function paddedMetricsBody(totalBytes: number): string {
  const prefix = "llamacpp:prompt_tokens_total 10\n";
  const padLine = "# pad\n";
  const padLength = totalBytes - prefix.length;
  if (padLength < 0 || padLength % padLine.length !== 0) {
    throw new Error(`metrics padding cannot fill ${String(totalBytes)} bytes exactly`);
  }
  return assertBodySize(`${prefix}${padLine.repeat(padLength / padLine.length)}`, totalBytes);
}

function makeStream(body: string): {
  stream: ReadableStream<Uint8Array>;
  stats: StreamStats;
} {
  const encoded = new TextEncoder().encode(body);
  const stats: StreamStats = { pulledBytes: 0, cancelled: false, drained: false };
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        if (offset >= encoded.byteLength) {
          stats.drained = true;
          controller.close();
          return;
        }
        const end = Math.min(offset + 65536, encoded.byteLength);
        const chunk = encoded.slice(offset, end);
        offset = end;
        stats.pulledBytes += chunk.byteLength;
        controller.enqueue(chunk);
        if (offset >= encoded.byteLength) {
          stats.drained = true;
          controller.close();
        }
      },
      cancel(): void {
        stats.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, stats };
}

function notFound(): Response {
  return new Response("not found", { status: 404 });
}

describe("probeWorkload body bound (#367)", () => {
  test("r1 exports the workload probe, slot progress, and engine metrics byte caps", () => {
    expect(
      (workloadProbe as unknown as Record<string, unknown>)["WORKLOAD_PROBE_MODELS_MAX_BYTES"],
    ).toBe(2097152);
    expect(
      (slotProgress as unknown as Record<string, unknown>)["SLOT_PROGRESS_MAX_BODY_BYTES"],
    ).toBe(4194304);
    expect((collector as unknown as Record<string, unknown>)["ENGINE_METRICS_MAX_BODY_BYTES"]).toBe(
      1048576,
    );
  });

  test("r2 refuses a streamed /v1/models body over the byte cap before parsing it", async () => {
    const modelsBody = makeStream(paddedModelsBody(3145728));
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/health")) return new Response("ok", { status: 200 });
      if (url.endsWith("/v1/models")) {
        return new Response(modelsBody.stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return notFound();
    });

    const result = await workloadProbe.probeWorkload(TARGET, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(result.reachable).toBe(true);
    expect(result.models).toEqual([]);
    expect(result.consecutiveErrors).toBe(0);
    expect(modelsBody.stats.pulledBytes).toBeLessThanOrEqual(2097152 + 2 * 65536);
    expect(modelsBody.stats.cancelled).toBe(true);
  });

  test("r3 refuses a declared /v1/models Content-Length over the cap without reading", async () => {
    const modelsBody = makeStream('{"data":[{"id":"m"}]}');
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/health")) return new Response("ok", { status: 200 });
      if (url.endsWith("/v1/models")) {
        return new Response(modelsBody.stream, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": "3000000",
          },
        });
      }
      return notFound();
    });

    const result = await workloadProbe.probeWorkload(TARGET, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(result.models).toEqual([]);
    expect(modelsBody.stats.pulledBytes).toBe(0);
  });

  test("r4 cancels or drains the /health body on a healthy probe", async () => {
    const healthBody = makeStream("ok");
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/health")) {
        return new Response(healthBody.stream, { status: 200 });
      }
      if (url.endsWith("/v1/models")) {
        return new Response('{"data":[{"id":"m"}]}', { status: 200 });
      }
      return notFound();
    });

    const result = await workloadProbe.probeWorkload(TARGET, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(healthBody.stats.cancelled || healthBody.stats.drained).toBe(true);
    expect(result.models).toEqual(["m"]);
  });

  test("r5 cancels or drains a non-OK /v1/models body", async () => {
    const modelsBody = makeStream("models unavailable");
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/health")) return new Response("ok", { status: 200 });
      if (url.endsWith("/v1/models")) {
        return new Response(modelsBody.stream, { status: 503 });
      }
      return notFound();
    });

    const result = await workloadProbe.probeWorkload(TARGET, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(result.models).toEqual([]);
    expect(result.reachable).toBe(true);
    expect(modelsBody.stats.cancelled || modelsBody.stats.drained).toBe(true);
  });

  test("r6 cancels or drains a non-OK /health body", async () => {
    const healthBody = makeStream("bad gateway");
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/health")) {
        return new Response(healthBody.stream, { status: 502 });
      }
      return notFound();
    });

    const result = await workloadProbe.probeWorkload(TARGET, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(result.reachable).toBe(false);
    expect(result.consecutiveErrors).toBe(1);
    expect(healthBody.stats.cancelled || healthBody.stats.drained).toBe(true);
  });
});

describe("readSlotProgress body bound (#367)", () => {
  test("r7 refuses a streamed /slots body over the byte cap before parsing it", async () => {
    const slotsBody = makeStream(paddedSlotsBody(5242880));
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/slots")) {
        return new Response(slotsBody.stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return notFound();
    });

    const reading = await slotProgress.readSlotProgress(ENDPOINT, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(reading.available).toBe(false);
    expect(reading.reason).toBe("oversized /slots body");
    expect(reading.slots).toEqual([]);
    expect(slotsBody.stats.pulledBytes).toBeLessThanOrEqual(4194304 + 2 * 65536);
    expect(slotsBody.stats.cancelled).toBe(true);
  });

  test("r8 cancels or drains a non-OK /slots body", async () => {
    const slotsBody = makeStream("missing");
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/slots")) {
        return new Response(slotsBody.stream, { status: 404 });
      }
      return notFound();
    });

    const reading = await slotProgress.readSlotProgress(ENDPOINT, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(reading.reason).toBe("HTTP 404");
    expect(slotsBody.stats.cancelled || slotsBody.stats.drained).toBe(true);
  });
});

describe("readEngineMetrics body bound (#367)", () => {
  test("r9 refuses a streamed /metrics body over the byte cap before parsing it", async () => {
    const metricsBody = makeStream(paddedMetricsBody(2097152));
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/metrics")) {
        return new Response(metricsBody.stream, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      return notFound();
    });

    const reading = await collector.readEngineMetrics(ENDPOINT, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(reading.available).toBe(false);
    if (reading.available) {
      expect.unreachable("an oversized /metrics body must report unavailable");
    }
    expect(reading.reason).toBe("oversized /metrics body");
    expect(reading.metrics).toEqual({
      promptTokensTotal: null,
      predictedTokensTotal: null,
      requestsProcessing: null,
      requestsDeferred: null,
    });
    expect(metricsBody.stats.pulledBytes).toBeLessThanOrEqual(1048576 + 2 * 65536);
    expect(metricsBody.stats.cancelled).toBe(true);
  });

  test("r10 cancels or drains a non-OK /metrics body", async () => {
    const metricsBody = makeStream("metrics unavailable");
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/metrics")) {
        return new Response(metricsBody.stream, { status: 500 });
      }
      return notFound();
    });

    const reading = await collector.readEngineMetrics(ENDPOINT, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(reading.available).toBe(false);
    if (reading.available) {
      expect.unreachable("a non-OK /metrics response must report unavailable");
    }
    expect(reading.reason).toBe("HTTP 500");
    expect(metricsBody.stats.cancelled || metricsBody.stats.drained).toBe(true);
  });
});

describe("small probe body parity guards (#367)", () => {
  test("a /v1/models body just under 2 MiB still parses", async () => {
    const modelsBody = makeStream(paddedModelsBody(2097151));
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/health")) return new Response("ok", { status: 200 });
      if (url.endsWith("/v1/models")) {
        return new Response(modelsBody.stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return notFound();
    });

    const result = await workloadProbe.probeWorkload(TARGET, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(result.models).toEqual(["m"]);
  });

  test("a small /slots array still parses", async () => {
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/slots")) {
        return new Response('[{"id":0,"is_processing":false}]', { status: 200 });
      }
      return notFound();
    });

    const reading = await slotProgress.readSlotProgress(ENDPOINT, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(reading.available).toBe(true);
    expect(reading.slots).toEqual([
      { id: 0, state: null, processing: false, nPast: null, nDecoded: null },
    ]);
  });

  test("a small /metrics text body still parses", async () => {
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/metrics")) {
        return new Response("llamacpp:prompt_tokens_total 10\n", { status: 200 });
      }
      return notFound();
    });

    const reading = await collector.readEngineMetrics(ENDPOINT, {
      fetch: stub,
      timeoutMs: 5000,
    });

    expect(reading.available).toBe(true);
    expect(reading.metrics).toEqual({
      promptTokensTotal: 10,
      predictedTokensTotal: null,
      requestsProcessing: null,
      requestsDeferred: null,
    });
  });
});
