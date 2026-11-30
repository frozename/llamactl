import type { ClusterNode } from "@llamactl/core/config/schema";

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createManagedProfileDemandGateway } from "../src/proxy/managed-profile-demand-gateway.js";
import { createPinnedManagedProfileDemandOwner } from "../src/proxy/managed-profile-demand-owner.js";
import { generateSelfSignedCert } from "../src/server/tls.js";

const binding = { alias: "exact-alias", ownerNodeId: "mac", profile: "target", workload: "host" };
const bearer = "disposable-fake-bearer";
let dir: string;
let server: ReturnType<typeof Bun.serve> | undefined;
let certificate: string;
let certificateFingerprint: string;
let selected = "initial";
let advertised = "exact-alias";
let chatStatus = 200;
let control: unknown;
let forwarded: { body: unknown; headers: Headers } | undefined;
let statusReads = 0;
let finalSeen = false;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-demand-tls-"));
  const generated = await generateSelfSignedCert({ dir, commonName: "demand.example.test" });
  certificate = generated.certPem;
  certificateFingerprint = generated.fingerprint;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: certificate, key: generated.keyPem },
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${bearer}`) {
        return new Response(null, { status: 401 });
      }
      const { pathname } = new URL(req.url);
      if (pathname === "/trpc/residencyStatus") {
        statusReads++;
        return Response.json([
          {
            result: {
              data: {
                node: binding.ownerNodeId,
                managed: {
                  ownerNodeId: binding.ownerNodeId,
                  ledger: "available",
                  profile: { kind: "selected", profile: selected },
                  claims: [{ workload: binding.workload, state: "resident" }],
                },
                leases: {
                  status: "available",
                  scope: "serving-process",
                  workloads: [{ workload: binding.workload, phase: "open" }],
                },
              },
            },
          },
        ]);
      }
      if (pathname === "/trpc/residencyApplyManagedProfile") {
        control = await req.json();
        selected = binding.profile;
        return Response.json([
          {
            result: {
              data: {
                ok: true,
                outcome: "stops-and-starts-ran",
                dryRun: false,
                node: binding.ownerNodeId,
                from: "initial",
                to: binding.profile,
                steps: [],
                deferred: [],
              },
            },
          },
        ]);
      }
      if (pathname === "/v1/models") return Response.json({ data: [{ id: advertised }] });
      if (pathname === "/v1/chat/completions") {
        if (chatStatus === 307) {
          return new Response(null, { status: 307, headers: { location: "/unintended" } });
        }
        forwarded = { body: await req.json(), headers: req.headers };
        return new Response("data: one\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      }
      finalSeen = true;
      return new Response(null, { status: 404 });
    },
  });
});

afterAll(async () => {
  await server?.stop(true);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function node(): ClusterNode {
  if (server === undefined) throw new Error("test server was not started");
  return {
    name: binding.ownerNodeId,
    endpoint: `https://127.0.0.1:${String(server.port)}`,
    certificate,
    certificateFingerprint,
    tlsServerName: "demand.example.test",
  };
}

const body = { model: binding.alias, messages: [{ role: "user", content: "hello" }], stream: true };

function req(): Request {
  return new Request("https://mini.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      authorization: "Bearer caller-only",
      cookie: "caller=only",
      "x-routing-override": "not-forwarded",
    },
  });
}

test("uses pinned owner HTTPS and authenticated V1, then forwards only the exact alias and bytes", async () => {
  const owner = createPinnedManagedProfileDemandOwner(node(), bearer);
  const gateway = createManagedProfileDemandGateway({
    bindings: [binding],
    ownerFor: () => owner,
    fallback: () => new Response(null, { status: 418 }),
  });
  const response = await gateway(req());
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("data: one\n\ndata: [DONE]\n\n");
  expect(control).toEqual({
    0: { node: "mac", from: "initial", to: "target", version: 1, dryRun: false, confirm: true },
  });
  expect(statusReads).toBe(3);
  expect(forwarded?.body).toEqual(body);
  expect(forwarded?.headers.get("authorization")).toBe(`Bearer ${bearer}`);
  expect(forwarded?.headers.has("cookie")).toBe(false);
  expect(forwarded?.headers.has("x-routing-override")).toBe(false);

  advertised = binding.alias + "-not-exact";
  forwarded = undefined;
  expect((await gateway(req())).status).toBe(503);
  expect(forwarded).toBeUndefined();
  advertised = binding.alias;

  chatStatus = 307;
  expect((await gateway(req())).status).toBe(503);
  expect(finalSeen).toBe(false);
});

test("rejects unpinned and plaintext owner configuration", () => {
  expect(() =>
    createPinnedManagedProfileDemandOwner({ ...node(), certificate: "" }, bearer),
  ).toThrow(/pinned HTTPS/);
  expect(() =>
    createPinnedManagedProfileDemandOwner({ ...node(), endpoint: "http://127.0.0.1" }, bearer),
  ).toThrow(/pinned HTTPS/);
  expect(() =>
    createPinnedManagedProfileDemandOwner({ ...node(), certificateFingerprint: "bad" }, bearer),
  ).toThrow(/fingerprint mismatch/);
});
