import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type InfraExtractor, installInfraPackage } from "../src/infra/install.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const FAKE_PAYLOAD = new TextEncoder().encode("fake-tarball-contents");
const FAKE_SHA = createHash("sha256").update(FAKE_PAYLOAD).digest("hex");
const ANY_SHA = "0".repeat(64);

function trackedBody(): {
  body: ReadableStream<Uint8Array>;
  cancelled: () => boolean;
} {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c): void {
      c.enqueue(new TextEncoder().encode("not found"));
    },
    cancel(): void {
      cancelled = true;
    },
  });
  return {
    body,
    cancelled: () => cancelled,
  };
}

const noopExtractor: InfraExtractor = async () => {
  await Promise.resolve();
};

describe("installInfraPackage response bodies", () => {
  let base = "";
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "llamactl-infra-body-release-"));
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    rmSync(base, { recursive: true, force: true });
  });

  // Part of #367
  test("cancels the response body when the tarball fetch returns 404", async () => {
    const tracked = trackedBody();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(tracked.body, { status: 404 }),
      )) as unknown as typeof globalThis.fetch;

    const result = await installInfraPackage({
      pkg: "llama-cpp",
      version: "b4500",
      tarballUrl: "https://pkgs.example.com/llama-cpp/b4500.tar.gz",
      sha256: ANY_SHA,
      base,
      extractor: noopExtractor,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("fetch-failed");
    expect(result.error).toContain("returned 404");
    expect(tracked.cancelled()).toBe(true);
  });

  // Part of #367
  test("cancels the response body when the tarball fetch returns 503", async () => {
    const tracked = trackedBody();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(tracked.body, { status: 503 }),
      )) as unknown as typeof globalThis.fetch;

    const result = await installInfraPackage({
      pkg: "llama-cpp",
      version: "b4500",
      tarballUrl: "https://pkgs.example.com/llama-cpp/b4500.tar.gz",
      sha256: ANY_SHA,
      base,
      extractor: noopExtractor,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("fetch-failed");
    expect(result.error).toContain("returned 503");
    expect(tracked.cancelled()).toBe(true);
  });

  // Part of #367
  test("keeps the status error when cancelling the body rejects", async () => {
    let cancelCalled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c): void {
        c.enqueue(new TextEncoder().encode("not found"));
      },
      cancel(): Promise<void> {
        cancelCalled = true;
        return Promise.reject(new Error("cancel exploded"));
      },
    });
    globalThis.fetch = (() =>
      Promise.resolve(new Response(body, { status: 404 }))) as unknown as typeof globalThis.fetch;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const result = await installInfraPackage({
        pkg: "llama-cpp",
        version: "b4500",
        tarballUrl: "https://pkgs.example.com/llama-cpp/b4500.tar.gz",
        sha256: ANY_SHA,
        base,
        extractor: noopExtractor,
      });
      // Let a swallowed (or unswallowed) cancel rejection surface.
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe("fetch-failed");
      expect(result.error).toContain("returned 404");
      expect(cancelCalled).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  // Part of #367
  test("does not wait for a body cancel that never settles", async () => {
    let cancelCalled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c): void {
        c.enqueue(new TextEncoder().encode("not found"));
      },
      cancel(): Promise<void> {
        cancelCalled = true;
        return new Promise<void>(() => undefined);
      },
    });
    globalThis.fetch = (() =>
      Promise.resolve(new Response(body, { status: 404 }))) as unknown as typeof globalThis.fetch;

    const outcome = await Promise.race([
      installInfraPackage({
        pkg: "llama-cpp",
        version: "b4500",
        tarballUrl: "https://pkgs.example.com/llama-cpp/b4500.tar.gz",
        sha256: ANY_SHA,
        base,
        extractor: noopExtractor,
      }),
      new Promise<"hung">((resolve) =>
        setTimeout(() => {
          resolve("hung");
        }, 500),
      ),
    ]);

    expect(outcome).not.toBe("hung");
    if (outcome === "hung" || outcome.ok) throw new Error("expected a fetch failure");
    expect(outcome.reason).toBe("fetch-failed");
    expect(outcome.error).toContain("returned 404");
    expect(cancelCalled).toBe(true);
  });

  // Part of #367
  test("still installs a successful response body to completion", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(FAKE_PAYLOAD, { status: 200 }),
      )) as unknown as typeof globalThis.fetch;
    const extractor: InfraExtractor = async (_tarballPath, destDir) => {
      await Promise.resolve();
      writeFileSync(join(destDir, "marker.txt"), "installed", "utf8");
    };

    const result = await installInfraPackage({
      pkg: "llama-cpp",
      version: "b4500",
      tarballUrl: "https://pkgs.example.com/llama-cpp/b4500.tar.gz",
      sha256: FAKE_SHA,
      base,
      extractor,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state).toBe("installed");
  });
});
