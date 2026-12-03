// Issue #335 batch 89 — pins console/browser-requests: the module-level
// history is newest-first, capped at 20 entries, and each payload field is
// kept only when its JSON form fits MAX_BYTES in UTF-8 bytes (inclusive),
// otherwise the field is nulled and the record is flagged truncated. The
// history has no getter, so it is read back through the hook with a probe
// component: react-dom/server takes the hook's getServerSnapshot argument,
// which is the same snapshot function the client subscribes to.

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { BrowserRequest } from "../../src/console/browser-requests";

import { saveBrowserRequest, useBrowserRequests } from "../../src/console/browser-requests";

const MAX_BYTES = 64 * 1024;
const encoder = new TextEncoder();

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value ?? null)).byteLength;
}

let seen: readonly BrowserRequest[] = [];

function Probe(): null {
  seen = useBrowserRequests();
  return null;
}

function readHistory(): readonly BrowserRequest[] {
  seen = [];
  renderToStaticMarkup(createElement(Probe));
  return seen;
}

function latestEntry(): BrowserRequest {
  const entry = readHistory()[0];
  if (!entry) throw new Error("browser request history is empty");
  return entry;
}

interface RecordOverrides {
  request?: unknown;
  response?: unknown;
}

function record(id: string, overrides: RecordOverrides = {}): BrowserRequest {
  return {
    id,
    node: "local",
    at: 1,
    path: "/v1/chat/completions",
    model: "m",
    status: 200,
    firstByteMs: 5,
    durationMs: 9,
    cancelled: false,
    truncated: false,
    request: overrides.request ?? { a: 1 },
    response: overrides.response ?? { b: 2 },
  };
}

// History is module-level state shared across this file, so every id is
// unique and only the cap test — which pushes everything else out — looks
// at the whole array.
describe("console browser request history (#335 batch 89)", () => {
  test("prepends each saved record", () => {
    saveBrowserRequest(record("order-a"));
    saveBrowserRequest(record("order-b"));

    const ids = readHistory()
      .slice(0, 2)
      .map((entry) => entry.id);
    expect(ids).toEqual(["order-b", "order-a"]);
  });

  test("caps history at 20 records, newest first", () => {
    const saved = Array.from({ length: 25 }, (_unused, index) => `cap-${String(index + 1)}`);
    for (const id of saved) saveBrowserRequest(record(id));

    const ids = readHistory().map((entry) => entry.id);
    expect(ids).toHaveLength(20);
    expect(ids).toEqual(
      Array.from({ length: 20 }, (_unused, index) => `cap-${String(25 - index)}`),
    );
    for (const id of saved.slice(0, 5)) expect(ids).not.toContain(id);
  });

  test("passes small payloads through untouched", () => {
    const input = record("passthrough-1");
    saveBrowserRequest(input);

    const saved = latestEntry();
    expect(saved.id).toBe(input.id);
    expect(saved.node).toBe(input.node);
    expect(saved.at).toBe(input.at);
    expect(saved.path).toBe(input.path);
    expect(saved.model).toBe(input.model);
    expect(saved.status).toBe(input.status);
    expect(saved.firstByteMs).toBe(input.firstByteMs);
    expect(saved.durationMs).toBe(input.durationMs);
    expect(saved.cancelled).toBe(input.cancelled);
    expect(saved.request).toEqual(input.request);
    expect(saved.response).toEqual(input.response);
    expect(saved.truncated).toBe(false);
  });

  test("keeps a request whose JSON is exactly the byte bound", () => {
    const payload = "a".repeat(MAX_BYTES - 2);
    expect(jsonBytes(payload)).toBe(MAX_BYTES);
    saveBrowserRequest(record("boundary-exact", { request: payload }));

    const saved = latestEntry();
    expect(saved.request).toEqual(payload);
    expect(saved.truncated).toBe(false);
  });

  test("nulls a request one byte over the bound", () => {
    const payload = "a".repeat(MAX_BYTES - 1);
    expect(jsonBytes(payload)).toBe(MAX_BYTES + 1);
    saveBrowserRequest(record("over-by-one", { request: payload }));

    const saved = latestEntry();
    expect(saved.request).toBeNull();
    expect(saved.truncated).toBe(true);
    expect(saved.response).toEqual({ b: 2 });
  });

  test("bounds on UTF-8 bytes, not string length", () => {
    const payload = "é".repeat(MAX_BYTES / 2);
    expect(JSON.stringify(payload).length).toBe(MAX_BYTES / 2 + 2);
    expect(jsonBytes(payload)).toBe(MAX_BYTES + 2);
    saveBrowserRequest(record("utf8-two-over", { request: payload }));

    const saved = latestEntry();
    expect(saved.request).toBeNull();
    expect(saved.truncated).toBe(true);
  });

  test("flags truncation when only the response overflows", () => {
    const payload = "a".repeat(MAX_BYTES - 1);
    expect(jsonBytes(payload)).toBe(MAX_BYTES + 1);
    saveBrowserRequest(record("response-only", { response: payload }));

    const saved = latestEntry();
    expect(saved.response).toBeNull();
    expect(saved.request).toEqual({ a: 1 });
    expect(saved.truncated).toBe(true);
  });
});
