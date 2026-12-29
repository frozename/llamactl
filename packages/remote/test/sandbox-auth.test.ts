import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { initTRPC } from "@trpc/server";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import type { StartAgentOptions } from "../src/server/serve.js";

import { hashToken } from "../src/server/auth.js";
import {
  liveSandboxClients,
  operatorMethodRefused,
  operatorSandboxRefused,
  requireSandboxClaims,
  sandboxClientFor,
  sandboxLiveHashes,
  sandboxOnly,
  type SandboxRequestContext,
  trpcServedElements,
} from "../src/server/sandbox-auth.js";

const ENDPOINT = "/trpc";

for (const path of [
  "/trpc/sandbox.acquire",
  "/trpc/sandbox.list,sandbox.acquire",
  "/trpc/sandbox.list%2Csandbox.acquire",
  "/trpc/%73andbox.acquire",
]) {
  test(`sandbox path admitted: ${path}`, () => {
    expect(sandboxOnly(path, ENDPOINT)).toBe(true);
  });
}

for (const path of [
  "/trpc/sandbox.acquire/",
  "/trpc//sandbox.acquire",
  "/trpc/sandbox.list%252Csandbox.acquire",
  "/trpc/sandbox.acquire,env",
  "/trpc/sandbox.acquire,",
  "/trpc/env",
  "/trpc/inferenceRpc.catalog",
  "/trpc/sandbox.",
  "/trpc/sandboxX.acquire",
  "/trpc/%E0%A4%A",
  "/trpcXsandbox.list",
  "/trpcsandbox.acquire",
]) {
  test(`sandbox path refused: ${path}`, () => {
    expect(sandboxOnly(path, ENDPOINT)).toBe(false);
  });
}

for (const path of [
  "/trpc/sandbox.acquire",
  "/trpc/sandbox.renew",
  "/trpc/sandbox.release",
  "/trpc/sandbox.list,sandbox.acquire",
  "/trpc/sandbox.list%2Csandbox.acquire",
  "/trpc/%73andbox.acquire",
  "/trpc//sandbox.acquire",
  "/trpc/sandbox.acquire/",
  "/trpc/sandbox.acquire//",
  "/trpc/env,sandbox.release",
  "/trpc/sandbox",
  "/trpcsandbox.acquire",
]) {
  test(`operator path refused: ${path}`, () => {
    expect(operatorSandboxRefused(path, ENDPOINT)).toBe(true);
  });
}

for (const path of [
  "/trpc/sandbox.list",
  "/trpc/sandbox.drain",
  "/trpc/sandbox.operatorOffer",
  "/trpc/sandbox.list,sandbox.drain",
  "/trpcsandbox.list",
  "/trpc/env",
  "/trpc/inferenceRpc.catalog",
  "/trpc/%E0%A4%A",
]) {
  test(`operator path admitted: ${path}`, () => {
    expect(operatorSandboxRefused(path, ENDPOINT)).toBe(false);
  });
}

const servedPaths: readonly (readonly [string, string[] | null])[] = [
  ["/trpcsandbox.acquire", ["sandbox.acquire"]],
  ["/trpc/sandbox.acquire/", ["sandbox.acquire"]],
  ["/trpc/%E0%A4%A", null],
  ["/else/sandbox.acquire", null],
];

for (const [path, elements] of servedPaths) {
  test(`tRPC served elements: ${path}`, () => {
    expect(trpcServedElements(path, ENDPOINT)).toEqual(elements);
  });
}

const tunnelMethods = [
  ["sandbox.acquire", true],
  ["sandbox.renew", true],
  ["sandbox.release", true],
  ["sandbox", true],
  ["//sandbox.acquire/", true],
  ["sandbox.list/", true],
  ["sandbox.acquireNew", true],
  ["sandbox.list", false],
  ["sandbox.drain", false],
  ["sandbox.operatorOffer", false],
  ["env", false],
  ["inferenceRpc.catalog", false],
] as const;

for (const [method, refused] of tunnelMethods) {
  test(`tunnel operator method: ${method}`, () => {
    expect(operatorMethodRefused(method)).toBe(refused);
  });
}

const sandboxToken = "ll_sbx_" + randomBytes(24).toString("base64url");
const client = { id: "ci", tokenHash: hashToken(sandboxToken), priorityCap: 2, maintenance: true };
const otherClient = {
  id: "other",
  tokenHash: hashToken("other"),
  priorityCap: 0,
  maintenance: false,
};
const claims = { clientId: "ci", priorityCap: 2, maintenance: true };

test("the matched client yields only request claims", () => {
  expect(sandboxClientFor(sandboxToken, [client])).toEqual(claims);
});

test("an unprefixed token cannot match even its own configured hash", () => {
  expect(sandboxClientFor("other", [otherClient])).toBeNull();
});

test("an unknown sandbox token cannot match", () => {
  expect(sandboxClientFor("ll_sbx_" + randomBytes(24).toString("base64url"), [client])).toBeNull();
});

test("a matching client is selected from multiple clients", () => {
  expect(sandboxClientFor(sandboxToken, [otherClient, client])).toEqual(claims);
});

test("a disabled block supplies no clients", () => {
  expect(liveSandboxClients({ enabled: false }, [])).toEqual([]);
});

test("a collision disables every client in an enabled block", () => {
  const { settings } = resolveSandboxBlock(
    {
      enabled: true,
      cellRoot: "/fixture/cell",
      imageAllowlist: [`registry.example/sandbox@sha256:${"a".repeat(64)}`],
      leaseDatabasePath: "/fixture/state/leases.sqlite",
      execTokenKeyFile: "/fixture/keys/exec",
      pool: { name: "inference", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
      admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
      clients: [client, otherClient],
      dataPlane: [
        {
          flavour: "linux-container",
          host: "worker.example",
          port: 22,
          user: "cell",
          hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
        },
      ],
    },
    [],
  );
  expect(liveSandboxClients(settings, [])).toEqual([client, otherClient]);
  expect(liveSandboxClients(settings, [otherClient.tokenHash])).toEqual([]);
});

test("live hashes include operator, worker, relay, peer and both tunnel bearers", () => {
  const tokenHash = hashToken("operator");
  const namedHash = hashToken("named");
  const workerHash = hashToken("worker");
  const tunnelKey = hashToken("worker-tunnel-key");
  const relayHash = hashToken("relay");
  const tunnelCentralHash = hashToken("tunnel-central");
  const peerHash = hashToken("peer");
  const dialBearer = "dial-bearer";
  const opts: StartAgentOptions = {
    tokenHash,
    bearerTokens: () => [{ name: "named", tokenHash: namedHash }],
    managedPeerColdCredentials: [{ name: "peer", tokenHash: peerHash, models: ["example.gguf"] }],
    workerRpc: {
      workerId: "worker",
      settings: () => ({
        versions: [],
        serviceCredentials: [
          {
            serviceId: "test-service",
            operations: ["catalog"],
            deployments: [],
            models: [],
            tenants: ["local"],
            credentialScopeId: "local",
            tokenHash: workerHash,
            tunnelKey,
          },
        ],
      }),
    },
    tunnelCentral: {
      expectedBearerHash: tunnelCentralHash,
      workerRpcRelay: () => ({ tokenHashes: [relayHash] }),
    },
    tunnelDial: { url: "ws://central.test/tunnel", bearer: dialBearer, nodeName: "fixture" },
  };
  expect(sandboxLiveHashes(opts)).toEqual(
    new Set([
      tokenHash,
      namedHash,
      workerHash,
      tunnelKey,
      relayHash,
      tunnelCentralHash,
      peerHash,
      hashToken(dialBearer),
    ]),
  );
});

const t = initTRPC.context<SandboxRequestContext>().create();
const needsClaims = t.procedure.query(({ ctx: { sandboxClaims } }) =>
  requireSandboxClaims(sandboxClaims === undefined ? {} : { sandboxClaims }),
);
const operatorProcedure = t.procedure.query(() => true);
const stub = t.router({
  sandbox: t.router({
    acquire: needsClaims,
    renew: needsClaims,
    release: needsClaims,
    drain: operatorProcedure,
    list: operatorProcedure,
  }),
});

for (const method of ["acquire", "renew", "release"] as const) {
  test(`${method} requires context verified by the sandbox gate`, async () => {
    const refusal = await stub
      .createCaller({})
      .sandbox[method]()
      .catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: "UNAUTHORIZED" });
    expect(await stub.createCaller({ sandboxClaims: claims }).sandbox[method]()).toEqual(claims);
  });
}

test("the stub operator procedures do not need sandbox claims", async () => {
  const caller = stub.createCaller({});
  expect(await caller.sandbox.list()).toBe(true);
  expect(await caller.sandbox.drain()).toBe(true);
});
