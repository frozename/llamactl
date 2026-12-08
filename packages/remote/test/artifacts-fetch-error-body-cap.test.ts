import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  agentAssetShaUrl,
  agentAssetUrl,
  fetchAgentRelease,
} from "../src/infra/artifacts-fetch.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const REPO = "frozename/llamactl";
const TARGET = "darwin-arm64";
const TAG = "v0.4.0";
const ERROR_CAP_BYTES = 64 * 1024;

let artifactsDir = "";
let originalFetch: typeof fetch;

interface BigBody {
  stream: ReadableStream<Uint8Array>;
  stats: {
    pulled: number;
    cancelled: boolean;
  };
}

function bigBody(prefixText: string, totalBytes = 8 * 1024 * 1024): BigBody {
  const stats = { pulled: 0, cancelled: false };
  const encoder = new TextEncoder();
  const filler = encoder.encode("x".repeat(1024));
  let first = true;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller): void {
      const chunk = first ? encoder.encode(prefixText) : filler;
      first = false;
      controller.enqueue(chunk);
      stats.pulled += chunk.byteLength;
      if (stats.pulled >= totalBytes) controller.close();
    },
    cancel(): void {
      stats.cancelled = true;
    },
  });
  return { stream, stats };
}

function routeFetch(routes: Record<string, () => Response>): void {
  globalThis.fetch = ((input: Request | URL | string) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const route = routes[url];
    if (route === undefined) return Promise.reject(new Error(`unexpected url: ${url}`));
    return Promise.resolve(route());
  }) as typeof fetch;
}

beforeEach(() => {
  artifactsDir = mkdtempSync(join(tmpdir(), "llamactl-artifacts-error-cap-"));
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(artifactsDir, { recursive: true, force: true });
});

describe("fetchAgentRelease error body caps", () => {
  test("latest-tag 404 body is capped and released", async () => {
    const latestUrl = `https://api.github.com/repos/${REPO}/releases/latest`;
    const body = bigBody("Not Found: release lookup refused");
    routeFetch({
      [latestUrl]: () => new Response(body.stream, { status: 404 }),
    });

    const result = await fetchAgentRelease({
      repo: REPO,
      version: "latest",
      target: TARGET,
      artifactsDir,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("resolve-failed");
    expect(result.message).toContain("GitHub API 404");
    expect(result.message).toContain("Not Found: release lookup refused");
    expect(body.stats.pulled).toBeLessThanOrEqual(ERROR_CAP_BYTES);
    expect(body.stats.cancelled).toBe(true);
  });

  test("binary asset 404 is capped and released", async () => {
    const binaryUrl = agentAssetUrl(REPO, TAG, TARGET);
    const shaUrl = agentAssetShaUrl(REPO, TAG, TARGET);
    const binaryBody = bigBody("binary asset missing");
    const shaText = `${"a".repeat(64)}  llamactl-agent-${TARGET}\n`;
    routeFetch({
      [binaryUrl]: () => new Response(binaryBody.stream, { status: 404 }),
      [shaUrl]: () => new Response(shaText, { status: 200 }),
    });

    const result = await fetchAgentRelease({
      repo: REPO,
      version: TAG,
      target: TARGET,
      artifactsDir,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("asset-missing");
    expect(result.message).toContain("returned 404");
    expect(binaryBody.stats.pulled).toBeLessThanOrEqual(ERROR_CAP_BYTES);
    expect(binaryBody.stats.cancelled).toBe(true);
  });

  test("sha asset 503 is capped and released", async () => {
    const binaryUrl = agentAssetUrl(REPO, TAG, TARGET);
    const shaUrl = agentAssetShaUrl(REPO, TAG, TARGET);
    const shaBody = bigBody("sha256 asset unavailable");
    routeFetch({
      [binaryUrl]: () => new Response("small binary", { status: 200 }),
      [shaUrl]: () => new Response(shaBody.stream, { status: 503 }),
    });

    const result = await fetchAgentRelease({
      repo: REPO,
      version: TAG,
      target: TARGET,
      artifactsDir,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("asset-missing");
    expect(result.message).toContain("returned 503");
    expect(shaBody.stats.pulled).toBeLessThanOrEqual(ERROR_CAP_BYTES);
    expect(shaBody.stats.cancelled).toBe(true);
  });

  test("an OK binary larger than the error cap is still read whole", async () => {
    const binaryUrl = agentAssetUrl(REPO, TAG, TARGET);
    const shaUrl = agentAssetShaUrl(REPO, TAG, TARGET);
    const binaryBytes = new Uint8Array(256 * 1024);
    for (let index = 0; index < binaryBytes.byteLength; index += 1) {
      binaryBytes[index] = index % 256;
    }
    const shaHex = createHash("sha256").update(binaryBytes).digest("hex");
    routeFetch({
      [binaryUrl]: () => new Response(binaryBytes, { status: 200 }),
      [shaUrl]: () => new Response(`${shaHex}\n`, { status: 200 }),
    });

    const result = await fetchAgentRelease({
      repo: REPO,
      version: TAG,
      target: TARGET,
      artifactsDir,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bytes).toBe(256 * 1024);
  });
});
