// Part of #335: pins the peer cold mount guards in
// packages/remote/src/server/peer-cold-mount.ts. Mutations covered:
// M1 prepare accepts a peer credential that collides with a privileged
//    source hash; M2 the whole prepare-time distinctness check is
//    dropped; M3 the per-request re-check in handle() is dropped, so a
//    credential added after prepare keeps being served; M4 isCredential
//    matches any bearer instead of only the peer cold bindings; M5 the
//    owner-required guard (tls / noAuth / cold / launch admission) is
//    dropped; M6 undefined or empty managedPeerColdCredentials no
//    longer short-circuits to undefined; M7 the distinctness check
//    passes when any (rather than every) peer credential is distinct.
//
// Every request here is a GET on the resolve route: the inner peer
// cold handler answers 404 peer_protocol_unavailable for non-POST
// before it reads any declarations, so no fixture state is touched.

import { expect, test } from "bun:test";

import type { ColdOwnerAdmission } from "../../src/residency/cold-owner-admission.js";
import type { StartAgentOptions } from "../../src/server/serve.js";

import { hashToken } from "../../src/server/auth.js";
import { preparePeerColdHandler } from "../../src/server/peer-cold-mount.js";

const NODE = "node-a";
const RESOLVE_URL = "https://node-a.test/_llamactl/peer-cold/v1/resolve";

function req(token?: string): Request {
  return new Request(RESOLVE_URL, {
    method: "GET",
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
}

function baseOptions(overrides: Record<string, unknown> = {}): StartAgentOptions {
  return {
    tokenHash: hashToken("primary-token"),
    tls: { certPath: "/unused/cert.pem", keyPath: "/unused/key.pem" },
    managedLaunchAdmission: { ownerNodeId: NODE },
    managedPeerColdCredentials: [
      { name: "gateway-1", tokenHash: hashToken("peer-token"), models: ["fixture/model.gguf"] },
    ],
    ...overrides,
  } as unknown as StartAgentOptions;
}

function mountFor(
  opts: StartAgentOptions,
  cold: ColdOwnerAdmission | undefined = {} as unknown as ColdOwnerAdmission,
): ReturnType<typeof preparePeerColdHandler> {
  return preparePeerColdHandler(opts, NODE, cold);
}

test("absent or empty peer cold bindings mount nothing (M6)", () => {
  const bare = {
    tls: undefined,
    managedLaunchAdmission: undefined,
  };
  expect(mountFor(baseOptions({ ...bare, managedPeerColdCredentials: undefined }), undefined)).toBe(
    undefined,
  );
  expect(mountFor(baseOptions({ ...bare, managedPeerColdCredentials: [] }), undefined)).toBe(
    undefined,
  );
});

const ownerCold = {} as unknown as ColdOwnerAdmission;

const ownerCases: {
  readonly label: string;
  readonly opts: StartAgentOptions;
  readonly cold: ColdOwnerAdmission | undefined;
}[] = [
  { label: "tls undefined", opts: baseOptions({ tls: undefined }), cold: ownerCold },
  { label: "noAuth true", opts: baseOptions({ noAuth: true }), cold: ownerCold },
  { label: "cold undefined", opts: baseOptions(), cold: undefined },
  {
    label: "managedLaunchAdmission undefined",
    opts: baseOptions({ managedLaunchAdmission: undefined }),
    cold: ownerCold,
  },
  {
    label: "ownerNodeId is another node",
    opts: baseOptions({ managedLaunchAdmission: { ownerNodeId: "node-b" } }),
    cold: ownerCold,
  },
];

for (const { label, opts, cold } of ownerCases) {
  test(`owner required when ${label} (M5)`, () => {
    expect(() => preparePeerColdHandler(opts, NODE, cold)).toThrow("ManagedPeerColdOwnerRequired");
  });
}

const peerHash = hashToken("peer-token");

const conflictCases: { readonly label: string; readonly opts: StartAgentOptions }[] = [
  {
    label: "tokenHash",
    opts: baseOptions({ tokenHash: peerHash }),
  },
  {
    label: "bearerTokens",
    opts: baseOptions({ bearerTokens: () => [{ name: "operator", tokenHash: peerHash }] }),
  },
  {
    label: "workerRpc service credential",
    opts: baseOptions({
      workerRpc: {
        workerId: "w",
        settings: () => ({
          versions: [],
          serviceCredentials: [
            {
              serviceId: "svc",
              operations: [],
              deployments: [],
              models: [],
              tenants: [],
              credentialScopeId: "scope",
              tokenHash: peerHash,
            },
          ],
        }),
      },
    }),
  },
  {
    label: "tunnel relay hash",
    opts: baseOptions({
      tunnelCentral: {
        expectedBearerHash: hashToken("tunnel"),
        workerRpcRelay: () => ({ tokenHashes: [peerHash] }),
      },
    }),
  },
  {
    label: "tunnel bearer hash",
    opts: baseOptions({ tunnelCentral: { expectedBearerHash: peerHash } }),
  },
];

for (const { label, opts } of conflictCases) {
  test(`peer credential colliding with ${label} fails prepare (M1, M2)`, () => {
    expect(() => mountFor(opts)).toThrow("ManagedPeerColdCredentialConflict");
  });
}

test("only the second of two peer credentials colliding fails prepare (M7)", () => {
  const opts = baseOptions({
    managedPeerColdCredentials: [
      { name: "gateway-1", tokenHash: hashToken("peer-token"), models: ["fixture/model.gguf"] },
      { name: "gateway-2", tokenHash: hashToken("peer-token-2"), models: ["fixture/model.gguf"] },
    ],
    bearerTokens: () => [{ name: "operator", tokenHash: hashToken("peer-token-2") }],
  });
  expect(() => mountFor(opts)).toThrow("ManagedPeerColdCredentialConflict");
});

test("distinct privileged hashes let prepare succeed (M1, M2)", () => {
  const mount = mountFor(
    baseOptions({
      tunnelCentral: {
        expectedBearerHash: hashToken("tunnel"),
        workerRpcRelay: () => ({ tokenHashes: [hashToken("relay-token")] }),
      },
    }),
  );
  expect(mount).toBeDefined();
});

test("a privileged hash added after prepare locks the route (M3)", async () => {
  const operatorTokens: { name: string; tokenHash: string }[] = [];
  const mount = mountFor(baseOptions({ bearerTokens: () => operatorTokens }));
  expect(mount).toBeDefined();

  const early = await mount?.handle(req("peer-token"));
  expect(early?.status).toBe(404);
  expect(((await early?.json()) as { error: { code: string } }).error.code).toBe(
    "peer_protocol_unavailable",
  );

  operatorTokens.push({ name: "operator", tokenHash: hashToken("peer-token") });

  const late = await mount?.handle(req("peer-token"));
  expect(late?.status).toBe(401);
  expect(((await late?.json()) as { error: { code: string } }).error.code).toBe("UNAUTHORIZED");
  expect(late?.headers.get("www-authenticate")).not.toBeNull();
});

test("isCredential matches only the peer cold bindings (M4)", () => {
  const mount = mountFor(baseOptions());
  expect(mount?.isCredential(req("peer-token"))).toBe(true);
  expect(mount?.isCredential(req("primary-token"))).toBe(false);
  expect(mount?.isCredential(req("unknown-token"))).toBe(false);
  expect(mount?.isCredential(req())).toBe(false);
  expect(
    mount?.isCredential(
      new Request(RESOLVE_URL, { method: "GET", headers: { authorization: "Basic x" } }),
    ),
  ).toBe(false);
});
