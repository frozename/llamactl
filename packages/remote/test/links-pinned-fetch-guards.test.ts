// Part of #335: pin makePinnedFetch fingerprint guard, pinned tls init and loopback endpoint edges.
import { type ClusterNode, LOCAL_NODE_ENDPOINT } from "@llamactl/core/config/schema";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { makePinnedFetch } from "../src/client/links.js";

const DER = Buffer.from("llamactl-links-pin-fixture-der");
const PEM = `-----BEGIN CERTIFICATE-----\n${DER.toString("base64")}\n-----END CERTIFICATE-----\n`;
const FP = `sha256:${createHash("sha256").update(DER).digest("hex")}`;
const REMOTE_ENDPOINT = "https://10.0.0.1:7843";
const LOOPBACK_ENDPOINT = "https://127.0.0.1:7843";

type NodeOverrides = {
  name: string;
  endpoint: string;
  certificate?: string;
  certificateFingerprint?: string;
  tlsServerName?: string;
};

function makeNode(overrides: NodeOverrides): ClusterNode {
  return overrides;
}

type RecordedTls = { ca?: unknown; serverName?: unknown };
type RecordedCall = {
  input: string | URL | Request;
  init: (RequestInit & { tls?: RecordedTls }) | undefined;
};

let recorded: RecordedCall[];
let savedFetch: typeof globalThis.fetch;

beforeEach(() => {
  recorded = [];
  savedFetch = globalThis.fetch;
  const stub = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    recorded.push({ input, init });
    return Promise.resolve(new Response("stub"));
  }) as unknown as typeof globalThis.fetch;
  globalThis.fetch = stub;
});

afterEach(() => {
  globalThis.fetch = savedFetch;
});

function mismatchMessage(expected: string): string {
  return `certificate fingerprint mismatch for node 'gpu1': ` + `expected ${expected}, got ${FP}`;
}

describe("makePinnedFetch fingerprint guard", () => {
  test("P1: remote node with a tampered fingerprint throws and never fetches", () => {
    const node = makeNode({
      name: "gpu1",
      endpoint: REMOTE_ENDPOINT,
      certificate: PEM,
      certificateFingerprint: `sha256:${"0".repeat(64)}`,
    });
    expect(() => makePinnedFetch(node)).toThrow(mismatchMessage(`sha256:${"0".repeat(64)}`));
    expect(recorded).toEqual([]);
  });

  test("P2: an expected fingerprint of a different length is a mismatch, not a RangeError", () => {
    const node = makeNode({
      name: "gpu1",
      endpoint: REMOTE_ENDPOINT,
      certificate: PEM,
      certificateFingerprint: "sha256:abc",
    });
    expect(() => makePinnedFetch(node)).toThrow(mismatchMessage("sha256:abc"));
    expect(recorded).toEqual([]);
  });

  test("P3: the mismatch guard also fires on a loopback endpoint that carries a certificate", () => {
    const node = makeNode({
      name: "gpu1",
      endpoint: LOOPBACK_ENDPOINT,
      certificate: PEM,
      certificateFingerprint: `sha256:${"0".repeat(64)}`,
    });
    expect(() => makePinnedFetch(node)).toThrow(mismatchMessage(`sha256:${"0".repeat(64)}`));
    expect(recorded).toEqual([]);
  });
});

describe("makePinnedFetch pinned tls init", () => {
  test("P4: a matching node forwards input/method/headers with the pinned tls init", async () => {
    const node = makeNode({
      name: "gpu1",
      endpoint: REMOTE_ENDPOINT,
      certificate: PEM,
      certificateFingerprint: FP,
      tlsServerName: "worker.example.test",
    });
    const fn = makePinnedFetch(node);
    const res = await fn("https://10.0.0.1:7843/trpc/x", {
      method: "POST",
      headers: { "x-a": "b" },
    });
    expect(await res.text()).toBe("stub");
    const call = recorded[0];
    expect(call?.input).toBe("https://10.0.0.1:7843/trpc/x");
    expect(call?.init?.method).toBe("POST");
    expect(call?.init?.headers).toEqual({ "x-a": "b" });
    expect(call?.init?.tls).toEqual({ ca: PEM, serverName: "worker.example.test" });
  });

  test("P5: caller-supplied tls cannot override the pinned tls (spread order regression M1)", async () => {
    const node = makeNode({
      name: "gpu1",
      endpoint: REMOTE_ENDPOINT,
      certificate: PEM,
      certificateFingerprint: FP,
      tlsServerName: "worker.example.test",
    });
    const fn = makePinnedFetch(node);
    const callerInit: RequestInit & { tls: { ca: string; rejectUnauthorized: boolean } } = {
      tls: { ca: "other-ca", rejectUnauthorized: false },
    };
    await fn("https://10.0.0.1:7843/trpc/x", callerInit);
    const tls = recorded[0]?.init?.tls;
    expect(tls?.ca).toBe(PEM);
    expect(tls !== undefined && Object.hasOwn(tls, "rejectUnauthorized")).toBe(false);
  });
});

describe("makePinnedFetch no-certificate nodes", () => {
  test("P6: a fingerprint without a certificate on a remote endpoint is a refusal, not a mismatch", () => {
    const node = makeNode({
      name: "gpu1",
      endpoint: REMOTE_ENDPOINT,
      certificateFingerprint: FP,
    });
    expect(() => makePinnedFetch(node)).toThrow(
      "node 'gpu1' has no pinned certificate; refusing to connect",
    );
  });

  test("P7: a loopback node without a certificate forwards init unchanged", async () => {
    const node = makeNode({ name: "gpu1", endpoint: LOOPBACK_ENDPOINT });
    const fn = makePinnedFetch(node);
    await fn("https://127.0.0.1:7843/trpc/x", { method: "POST", headers: { "x-a": "b" } });
    const init = recorded[0]?.init;
    expect(init !== undefined && Object.hasOwn(init, "tls")).toBe(false);
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({ "x-a": "b" });
  });

  test("P8a: inproc endpoints (sentinel and other-node) do not throw", () => {
    const local = makeNode({ name: "gpu1", endpoint: LOCAL_NODE_ENDPOINT });
    const other = makeNode({ name: "gpu1", endpoint: "inproc://other-node" });
    expect(() => makePinnedFetch(local)).not.toThrow();
    expect(() => makePinnedFetch(other)).not.toThrow();
  });

  test("P8b: a hostname merely containing localhost is still remote", () => {
    const node = makeNode({ name: "gpu1", endpoint: "https://localhost.example.com:7843" });
    expect(() => makePinnedFetch(node)).toThrow(
      "node 'gpu1' has no pinned certificate; refusing to connect",
    );
  });

  test("P8c: other loopback-adjacent IPv4 addresses are still remote", () => {
    const node = makeNode({ name: "gpu1", endpoint: "https://127.0.0.2:7843" });
    expect(() => makePinnedFetch(node)).toThrow(
      "node 'gpu1' has no pinned certificate; refusing to connect",
    );
  });

  test("P8d: other IPv6 loopback-adjacent addresses are still remote", () => {
    const node = makeNode({ name: "gpu1", endpoint: "https://[::2]:7843" });
    expect(() => makePinnedFetch(node)).toThrow(
      "node 'gpu1' has no pinned certificate; refusing to connect",
    );
  });

  test("P8e: a non-URL endpoint yields the refusal, not a URL TypeError", () => {
    const node = makeNode({ name: "gpu1", endpoint: "not a url" });
    const make = (): void => {
      makePinnedFetch(node);
    };
    expect(make).toThrow("node 'gpu1' has no pinned certificate; refusing to connect");
    expect(make).not.toThrowError(TypeError);
  });
});
