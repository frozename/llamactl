// Part of #367
/* eslint-disable @typescript-eslint/require-await -- Healer probe body-release tests use synchronous fetch fakes behind the async fetch type. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import { probeFleet, type ProbeReport } from "../src/index.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

let runtimeDir = "";

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-probe-body-release-"));
});
afterEach(() => {
  rmSync(runtimeDir, { recursive: true, force: true });
});

function writeFiles(
  kube: Record<string, unknown>,
  providers: Record<string, unknown>,
): { kubeconfigPath: string; siriusProvidersPath: string } {
  const kubeconfigPath = join(runtimeDir, "kubeconfig.yaml");
  writeFileSync(kubeconfigPath, stringify(kube));
  const siriusProvidersPath = join(runtimeDir, "sirius-providers.yaml");
  writeFileSync(siriusProvidersPath, stringify(providers));
  return { kubeconfigPath, siriusProvidersPath };
}

function writeFixture(): { kubeconfigPath: string; siriusProvidersPath: string } {
  return writeFiles(
    {
      apiVersion: "llamactl/v1",
      kind: "Config",
      currentContext: "home",
      contexts: [{ name: "home", cluster: "c1" }],
      clusters: [
        {
          name: "c1",
          nodes: [
            {
              name: "gw1",
              kind: "gateway",
              cloud: { provider: "openai", baseUrl: "http://gw1.test/v1" },
            },
          ],
        },
      ],
    },
    {
      providers: [{ name: "p1", kind: "openai", baseUrl: "http://p1.test/v1" }],
    },
  );
}

function makeNeverendingFetchFake(opts: { status: number; cancelRejects?: boolean }): {
  fakeFetch: typeof globalThis.fetch;
  recordedUrls: string[];
  cancels: { count: number };
} {
  const recordedUrls: string[] = [];
  const cancels = { count: 0 };
  const fakeFetch = async (url: string | URL): Promise<Response> => {
    recordedUrls.push(String(url));
    const stream = new ReadableStream<Uint8Array>({
      pull(c): void {
        c.enqueue(new TextEncoder().encode("x".repeat(1024)));
      },
      cancel(): Promise<void> {
        cancels.count += 1;
        return opts.cancelRejects
          ? Promise.reject(new Error("cancel rejected"))
          : Promise.resolve();
      },
    });
    return new Response(stream, { status: opts.status });
  };
  return { fakeFetch: fakeFetch as unknown as typeof globalThis.fetch, recordedUrls, cancels };
}

async function probeWithFixture(fakeFetch: typeof globalThis.fetch): Promise<ProbeReport> {
  const { kubeconfigPath, siriusProvidersPath } = writeFixture();
  return await probeFleet({
    kubeconfigPath,
    siriusProvidersPath,
    fetch: fakeFetch,
    timeoutMs: 1000,
    now: () => 1_700_000_000_000,
  });
}

describe("probeFleet — response bodies are released", () => {
  test("cancels every body after a 200 response", async () => {
    const { fakeFetch, recordedUrls, cancels } = makeNeverendingFetchFake({ status: 200 });

    const report = await probeWithFixture(fakeFetch);

    expect(report.probes).toHaveLength(2);
    expect(report.probes.map((p) => p.state)).toEqual(["healthy", "healthy"]);
    expect(report.probes.map((p) => p.status)).toEqual([200, 200]);
    expect(report.unhealthy).toBe(0);
    expect(recordedUrls).toEqual(["http://gw1.test/v1", "http://p1.test/v1"]);
    expect(cancels.count).toBe(2);
  });

  test("cancels every body after a 503 response", async () => {
    const { fakeFetch, cancels } = makeNeverendingFetchFake({ status: 503 });

    const report = await probeWithFixture(fakeFetch);

    expect(report.probes).toHaveLength(2);
    expect(report.probes.map((p) => p.state)).toEqual(["unhealthy", "unhealthy"]);
    expect(report.probes.map((p) => p.status)).toEqual([503, 503]);
    for (const probe of report.probes) expect(probe).not.toHaveProperty("error");
    expect(report.unhealthy).toBe(2);
    expect(cancels.count).toBe(2);
  });

  test("a rejected cancel does not fail a healthy probe", async () => {
    const { fakeFetch, cancels } = makeNeverendingFetchFake({
      status: 200,
      cancelRejects: true,
    });

    const report = await probeWithFixture(fakeFetch);

    expect(report.probes).toHaveLength(2);
    expect(report.probes.map((p) => p.state)).toEqual(["healthy", "healthy"]);
    expect(report.probes.map((p) => p.status)).toEqual([200, 200]);
    for (const probe of report.probes) expect(probe).not.toHaveProperty("error");
    expect(report.unhealthy).toBe(0);
    expect(cancels.count).toBe(2);
  });

  test("latency is time-to-headers and excludes the body cancel", async () => {
    const clock = { t: 1_700_000_000_000 };
    let cancels = 0;
    const fakeFetch = async (): Promise<Response> => {
      // Headers arrive 20ms after the request starts.
      clock.t += 20;
      const stream = new ReadableStream<Uint8Array>({
        pull(c): void {
          c.enqueue(new TextEncoder().encode("x".repeat(1024)));
        },
        cancel(): Promise<void> {
          // A slow cancel must not count toward the probe latency.
          cancels += 1;
          clock.t += 500;
          return Promise.resolve();
        },
      });
      return new Response(stream, { status: 200 });
    };
    const { kubeconfigPath, siriusProvidersPath } = writeFixture();

    const report = await probeFleet({
      kubeconfigPath,
      siriusProvidersPath,
      fetch: fakeFetch as unknown as typeof globalThis.fetch,
      timeoutMs: 1000,
      now: () => clock.t,
    });

    expect(report.probes).toHaveLength(2);
    expect(report.probes.map((p) => p.state)).toEqual(["healthy", "healthy"]);
    expect(report.probes.map((p) => p.latencyMs)).toEqual([20, 20]);
    expect(cancels).toBe(2);
  });

  test("a null body response is healthy without cancellation", async () => {
    const recordedUrls: string[] = [];
    const fakeFetch = async (url: string | URL): Promise<Response> => {
      recordedUrls.push(String(url));
      return new Response(null, { status: 204 });
    };
    const { kubeconfigPath, siriusProvidersPath } = writeFixture();

    const report = await probeFleet({
      kubeconfigPath,
      siriusProvidersPath,
      fetch: fakeFetch as unknown as typeof globalThis.fetch,
      timeoutMs: 1000,
      now: () => 1_700_000_000_000,
    });

    expect(report.probes).toHaveLength(2);
    expect(report.probes.map((p) => p.state)).toEqual(["healthy", "healthy"]);
    expect(report.probes.map((p) => p.status)).toEqual([204, 204]);
    expect(report.unhealthy).toBe(0);
    expect(recordedUrls).toEqual(["http://gw1.test/v1", "http://p1.test/v1"]);
  });
});
