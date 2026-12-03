// Issue frozename/llamactl#367 — RED contract for pinned dispatch-client
// retention: credential, certificate, and endpoint rotation must rebuild the
// client and evict the superseded entry instead of letting stale clients live
// forever in the module-level cache.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { ClusterNode } from "../../src/index.js";

import * as dispatchRouter from "../../src/dispatch/router.js";
import {
  __resetDispatchClientCacheForTests,
  type DispatchTarget,
  getDispatchClient,
} from "../../src/dispatch/router.js";

const DEFAULT_ENDPOINT = "https://agent-a.invalid:7843";
const T1 = "ll_agt_A" + "x".repeat(24) + "1";
const T2 = "ll_agt_A" + "x".repeat(24) + "2";
const T3 = "ll_agt_B" + "y".repeat(25);

beforeEach(() => {
  __resetDispatchClientCacheForTests();
});

afterEach(() => {
  __resetDispatchClientCacheForTests();
});

function spyFactory(calls: ClusterNode[]) {
  return (node: ClusterNode) => {
    calls.push(node);
    return (): Promise<Response> => Promise.resolve(new Response("{}"));
  };
}

function target(
  name: string,
  opts: { endpoint?: string; token: string; fingerprint?: string | null; sni?: string },
): DispatchTarget {
  const node: NonNullable<DispatchTarget["node"]> = {
    name,
    endpoint: opts.endpoint ?? DEFAULT_ENDPOINT,
    certificate: null,
    certificateFingerprint: opts.fingerprint ?? null,
  };
  if (opts.sni !== undefined) node.tlsServerName = opts.sni;
  return {
    kind: "remote",
    node,
    token: opts.token,
  };
}

describe("dispatch client cache retention", () => {
  test("rebuilds the client when a rotation keeps the token's 8-char prefix", () => {
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);

    const c1 = getDispatchClient(target("a", { token: T1 }), factory);
    const c2 = getDispatchClient(target("a", { token: T2 }), factory);

    expect(c2).not.toBe(c1);
    expect(calls.length).toBe(2);
    expect(calls.at(-1)?.name).toBe("a");
  });

  test("evicts the superseded client when the token rotates", () => {
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);

    const c1 = getDispatchClient(target("a", { token: T1 }), factory);
    const c2 = getDispatchClient(target("a", { token: T3 }), factory);
    const c3 = getDispatchClient(target("a", { token: T1 }), factory);

    expect(c2).not.toBe(c1);
    expect(c3).not.toBe(c1);
    expect(calls.length).toBe(3);
  });

  test("evicts the superseded client when the certificate fingerprint rotates", () => {
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);

    const c1 = getDispatchClient(target("a", { token: T1, fingerprint: "sha256:aa" }), factory);
    const c2 = getDispatchClient(target("a", { token: T1, fingerprint: "sha256:bb" }), factory);
    const c3 = getDispatchClient(target("a", { token: T1, fingerprint: "sha256:aa" }), factory);

    expect(c2).not.toBe(c1);
    expect(c3).not.toBe(c1);
    expect(calls.length).toBe(3);
  });

  test("evicts the superseded client when the endpoint rotates", () => {
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);

    const c1 = getDispatchClient(target("a", { token: T1 }), factory);
    const c2 = getDispatchClient(
      target("a", { token: T1, endpoint: "https://agent-a.invalid:7844" }),
      factory,
    );
    const c3 = getDispatchClient(target("a", { token: T1 }), factory);

    expect(c2).not.toBe(c1);
    expect(c3).not.toBe(c1);
    expect(calls.length).toBe(3);
  });

  test("evicts the superseded client when the TLS server name rotates", () => {
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);

    const c1 = getDispatchClient(target("a", { token: T1, sni: "agent-a.local" }), factory);
    const c2 = getDispatchClient(target("a", { token: T1, sni: "agent-a2.local" }), factory);
    const c3 = getDispatchClient(target("a", { token: T1, sni: "agent-a.local" }), factory);

    expect(c2).not.toBe(c1);
    expect(c3).not.toBe(c1);
    expect(calls.length).toBe(3);
    expect(calls.at(-1)?.tlsServerName).toBe("agent-a.local");
  });

  test("bounds retained client cardinality per node", () => {
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);
    const sizeFn = (dispatchRouter as unknown as Record<string, unknown>)[
      "__dispatchClientCacheSizeForTests"
    ];
    expect(typeof sizeFn).toBe("function");

    for (let i = 0; i < 25; i++) {
      const tok = `${String(i).padStart(8, "0")}-tok`;
      getDispatchClient(target("a", { token: tok }), factory);
    }
    expect((sizeFn as () => number)()).toBe(1);
    getDispatchClient(target("b", { token: T1 }), factory);

    expect(calls.length).toBe(26);
    expect((sizeFn as () => number)()).toBe(2);
  });

  test("repeating an identical target reuses the same client", () => {
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);

    const c1 = getDispatchClient(target("a", { token: T1 }), factory);
    const c2 = getDispatchClient(target("a", { token: T1 }), factory);
    const c3 = getDispatchClient(target("a", { token: T1 }), factory);

    expect(c2).toBe(c1);
    expect(c3).toBe(c1);
    expect(calls.length).toBe(1);
  });

  test("keeps independent entries for distinct node names", () => {
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);

    const a1 = getDispatchClient(target("a", { token: T1 }), factory);
    getDispatchClient(
      target("b", { token: T1, endpoint: "https://agent-b.invalid:7843" }),
      factory,
    );
    const a2 = getDispatchClient(target("a", { token: T1 }), factory);

    expect(a2).toBe(a1);
    expect(calls.length).toBe(2);
  });

  test("rejects a remote target without node or token", () => {
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);
    const missingNode: DispatchTarget = { kind: "remote", token: T1 };
    const missingToken: DispatchTarget = {
      kind: "remote",
      node: {
        name: "a",
        endpoint: DEFAULT_ENDPOINT,
        certificate: null,
        certificateFingerprint: null,
      },
    };

    expect(() => getDispatchClient(missingNode, factory)).toThrow(
      /remote target missing node or token/,
    );
    expect(() => getDispatchClient(missingToken, factory)).toThrow(
      /remote target missing node or token/,
    );
    expect(calls.length).toBe(0);
  });
});
