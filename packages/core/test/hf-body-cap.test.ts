// Part of #367
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ResolvedEnv } from "../src/types.js";

import {
  fetchModelInfo,
  fetchRepoTree,
  fetchWithCache,
  HF_FETCH_TIMEOUT_MS,
  modelInfoCacheFile,
  repoTreeCacheFile,
} from "../src/hf.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "../src/safe-fs.js";

const CAP = 16 * 1024 * 1024;
const MIB = 1024 * 1024;
const encoder = new TextEncoder();

type FetchStub = (url: string, init?: RequestInit) => Promise<Response>;

interface ControlledBody {
  stream: ReadableStream<Uint8Array>;
  state: { cancelled: boolean; pulls: number };
}

function controlledBody(chunks: Uint8Array[]): ControlledBody {
  const state = { cancelled: false, pulls: 0 };
  let nextIndex = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        state.pulls += 1;
        const chunk = chunks[nextIndex];
        nextIndex += 1;
        if (chunk) {
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

/** A body that yields `head` and then stalls forever without closing. */
function stalledBody(head: Uint8Array): ControlledBody {
  const state = { cancelled: false, pulls: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller): Promise<void> | undefined {
        state.pulls += 1;
        if (state.pulls === 1) {
          controller.enqueue(head);
          return undefined;
        }
        return new Promise<void>(() => undefined);
      },
      cancel(): void {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

function splitChunks(bytes: Uint8Array, chunkSize: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.subarray(offset, offset + chunkSize));
  }
  return chunks;
}

function repeatedChunks(totalBytes: number, chunkSize: number): Uint8Array[] {
  return splitChunks(new Uint8Array(totalBytes).fill(0x78), chunkSize);
}

let resolved: ResolvedEnv;
let dir: string;
let realFetch: typeof globalThis.fetch;
let stderrChunks: string[];
let restoreStderr: () => void;
let fetchInits: (RequestInit | undefined)[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-body-cap-"));
  resolved = {
    LOCAL_AI_RUNTIME_DIR: dir,
    LOCAL_AI_DISCOVERY_AUTHOR: "unsloth",
    LOCAL_AI_DISCOVERY_LIMIT: "24",
    LOCAL_AI_DISCOVERY_SEARCH: "GGUF",
  } as unknown as ResolvedEnv;
  realFetch = globalThis.fetch;
  stderrChunks = [];
  fetchInits = [];
  const stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  restoreStderr = (): void => {
    stderrSpy.mockRestore();
  };
});

afterEach(() => {
  Object.defineProperty(globalThis, "fetch", {
    value: realFetch,
    writable: true,
    configurable: true,
  });
  restoreStderr();
  rmSync(dir, { recursive: true, force: true });
});

function writeCache(file: string, body: string, mtimeSec: number): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  const mtime = new Date(mtimeSec * 1000);
  utimesSync(file, mtime, mtime);
}

function readCache(file: string): string {
  return readFileSync(file, "utf8");
}

function setFetchStub(fn: FetchStub): void {
  Object.defineProperty(globalThis, "fetch", {
    value: (url: string, init?: RequestInit): Promise<Response> => {
      fetchInits.push(init);
      return fn(url, init);
    },
    writable: true,
    configurable: true,
  });
}

describe("HF response body bounds", () => {
  test("streamed over-cap repo tree falls back to the stale cache and is never cached", async () => {
    const cacheFile = repoTreeCacheFile(resolved.LOCAL_AI_RUNTIME_DIR, "org/a");
    const staleTree = [{ type: "file" as const, path: "a.gguf", size: 1 }];
    const staleBody = JSON.stringify(staleTree);
    writeCache(cacheFile, staleBody, 0);
    const body = controlledBody(repeatedChunks(CAP + 1, MIB));
    setFetchStub(() => Promise.resolve(new Response(body.stream, { status: 200 })));

    const result = await fetchRepoTree("org/a", resolved, {});

    expect(result).toEqual(staleTree);
    expect(readCache(cacheFile)).toBe(staleBody);
    expect(body.state.cancelled).toBe(true);
    expect(stderrChunks.join("")).toContain("HF fetch failed for");
  });

  test("declared over-cap content-length is refused before reading", async () => {
    const cacheFile = modelInfoCacheFile(resolved.LOCAL_AI_RUNTIME_DIR, "org/a");
    const staleInfo = { id: "org/a", downloads: 7 };
    const staleBody = JSON.stringify(staleInfo);
    writeCache(cacheFile, staleBody, 0);
    const body = controlledBody([encoder.encode('{"id":"org/a","likes":1}')]);
    setFetchStub(() =>
      Promise.resolve(
        new Response(body.stream, {
          status: 200,
          headers: { "content-length": String(CAP + 1) },
        }),
      ),
    );

    const result = await fetchModelInfo("org/a", resolved, {});

    expect(result).toEqual(staleInfo);
    expect(readCache(cacheFile)).toBe(staleBody);
    expect(body.state.pulls).toBe(0);
    expect(body.state.cancelled).toBe(true);
  });

  test("non-2xx replies release their unread body", async () => {
    const cacheFile = modelInfoCacheFile(resolved.LOCAL_AI_RUNTIME_DIR, "org/a");
    const staleInfo = { id: "org/a", downloads: 7 };
    writeCache(cacheFile, JSON.stringify(staleInfo), 0);
    const body = controlledBody([encoder.encode("service unavailable")]);
    setFetchStub(() => Promise.resolve(new Response(body.stream, { status: 503 })));

    const result = await fetchModelInfo("org/a", resolved, {});

    expect(result).toEqual(staleInfo);
    expect(stderrChunks.join("")).toContain("HF returned status 503");
    expect(body.state.cancelled).toBe(true);
  });

  test("model-info requests are time-bounded", async () => {
    const body = controlledBody([encoder.encode('{"id":"org/a"}')]);
    setFetchStub(() => Promise.resolve(new Response(body.stream, { status: 200 })));

    const result = await fetchModelInfo("org/a", resolved, {});

    expect(result).toEqual({ id: "org/a" });
    expect(fetchInits).toHaveLength(1);
    const init = fetchInits[0];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal?.aborted).toBe(false);
  });

  test("guard: under-cap utf-8 split across chunks decodes exactly and caches the original text", async () => {
    const payload = { id: "org/a", note: "café — ok" };
    const json = JSON.stringify(payload);
    const encoded = encoder.encode(json);
    const emDashStart = encoded.indexOf(0xe2);
    expect(emDashStart).toBeGreaterThanOrEqual(0);
    const splitIndex = emDashStart + 1;
    const body = controlledBody([encoded.subarray(0, splitIndex), encoded.subarray(splitIndex)]);
    setFetchStub(() => Promise.resolve(new Response(body.stream, { status: 200 })));

    const result = await fetchModelInfo("org/a", resolved, {});

    expect(result).toEqual(payload);
    const cacheFile = modelInfoCacheFile(resolved.LOCAL_AI_RUNTIME_DIR, "org/a");
    expect(readCache(cacheFile)).toBe(json);
  });

  test("the HF request deadline is 30 s", () => {
    expect(HF_FETCH_TIMEOUT_MS).toBe(30_000);
  });

  test("a body that stalls mid-read times out, keeps the stale cache and caches nothing truncated", async () => {
    const cacheFile = modelInfoCacheFile(resolved.LOCAL_AI_RUNTIME_DIR, "org/a");
    const staleBody = JSON.stringify({ id: "org/a", downloads: 7 });
    writeCache(cacheFile, staleBody, 0);
    const body = stalledBody(encoder.encode('{"id":"org/a",'));
    setFetchStub(() => Promise.resolve(new Response(body.stream, { status: 200 })));

    const result = await fetchWithCache({
      url: "https://huggingface.co/api/models/org/a",
      cacheFile,
      ttlSeconds: 1,
      timeoutMs: 50,
    });

    expect(result).toBe(staleBody);
    expect(readCache(cacheFile)).toBe(staleBody);
    expect(body.state.pulls).toBeGreaterThanOrEqual(2);
    expect(fetchInits[0]?.signal?.aborted).toBe(true);
    expect(stderrChunks.join("")).toContain("HF fetch failed for");
  }, 2_000);

  test("a streamed body of exactly the cap is accepted and cached", async () => {
    const cacheFile = repoTreeCacheFile(resolved.LOCAL_AI_RUNTIME_DIR, "org/a");
    const body = controlledBody(repeatedChunks(CAP, MIB));
    setFetchStub(() => Promise.resolve(new Response(body.stream, { status: 200 })));

    const result = await fetchWithCache({
      url: "https://huggingface.co/api/models/org/a/tree/main",
      cacheFile,
      ttlSeconds: 1,
    });

    expect(result?.length).toBe(CAP);
    expect(readCache(cacheFile).length).toBe(CAP);
    expect(body.state.cancelled).toBe(false);
  });

  test("a declared content-length of exactly the cap is accepted and cached", async () => {
    const cacheFile = repoTreeCacheFile(resolved.LOCAL_AI_RUNTIME_DIR, "org/a");
    const body = controlledBody(repeatedChunks(CAP, MIB));
    setFetchStub(() =>
      Promise.resolve(
        new Response(body.stream, {
          status: 200,
          headers: { "content-length": String(CAP) },
        }),
      ),
    );

    const result = await fetchWithCache({
      url: "https://huggingface.co/api/models/org/a/tree/main",
      cacheFile,
      ttlSeconds: 1,
    });

    expect(result?.length).toBe(CAP);
    expect(readCache(cacheFile).length).toBe(CAP);
    expect(body.state.pulls).toBeGreaterThan(0);
  });

  test("a 404 reply is not cached as success and its body is cancelled", async () => {
    const cacheFile = modelInfoCacheFile(resolved.LOCAL_AI_RUNTIME_DIR, "org/missing");
    const body = controlledBody([encoder.encode('{"error":"Repository not found"}')]);
    setFetchStub(() => Promise.resolve(new Response(body.stream, { status: 404 })));

    const result = await fetchWithCache({
      url: "https://huggingface.co/api/models/org/missing",
      cacheFile,
      ttlSeconds: 1,
    });

    expect(result).toBeNull();
    expect(existsSync(cacheFile)).toBe(false);
    expect(body.state.cancelled).toBe(true);
    expect(stderrChunks.join("")).toContain("HF returned status 404");
  });
});
