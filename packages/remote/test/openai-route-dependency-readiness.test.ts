import { openaiProxy } from "@llamactl/core";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { generateToken } from "../src/server/auth.js";
import { startAgentServer } from "../src/server/serve.js";
import { generateSelfSignedCert } from "../src/server/tls.js";

async function withAgent(
  run: (root: string, catalog: (include?: "declared") => Promise<Response>) => Promise<void>,
  poll = false,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "llamactl-route-dependencies-"));
  const vars = {
    LOCAL_AI_RUNTIME_DIR: root,
    DEV_STORAGE: root,
    LLAMACTL_CONFIG: join(root, "kubeconfig.yaml"),
  };
  const previousStorage = process.env["DEV_STORAGE"];
  const previousRuntime = process.env["LOCAL_AI_RUNTIME_DIR"];
  const previousConfig = process.env["LLAMACTL_CONFIG"];
  Object.assign(process.env, vars);
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
  openaiProxy.setPeerSnapshots(new Map());
  const { token, hash } = generateToken();
  const agent = startAgentServer({
    tokenHash: hash,
    peerSnapshotPoll: poll,
    peerSnapshotPollIntervalMs: 1_000_000,
  });
  try {
    const catalog = (include?: "declared"): Promise<Response> => {
      const url = new URL("/v1/models", agent.url);
      if (include) url.searchParams.set("include", include);
      return fetch(url, { headers: { authorization: `Bearer ${token}` } });
    };
    expect((await fetch(`${agent.url}/health`)).status).toBe(200);
    expect((await fetch(`${agent.url}/v1/models`)).status).toBe(401);
    await run(root, catalog);
  } finally {
    await agent.stop();
    if (previousStorage === undefined) delete process.env["DEV_STORAGE"];
    else process.env["DEV_STORAGE"] = previousStorage;
    if (previousRuntime === undefined) delete process.env["LOCAL_AI_RUNTIME_DIR"];
    else process.env["LOCAL_AI_RUNTIME_DIR"] = previousRuntime;
    if (previousConfig === undefined) delete process.env["LLAMACTL_CONFIG"];
    else process.env["LLAMACTL_CONFIG"] = previousConfig;
    openaiProxy.setPeerSnapshots(new Map());
    openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
    rmSync(root, { recursive: true, force: true });
  }
}

test("reports an unreadable workload inventory as a sanitized 503 and recovers in place", async () => {
  await withAgent(async (root, catalog) => {
    writeFileSync(join(root, "workloads"), "");
    const broken = await catalog();
    expect(broken.status).toBe(503);
    expect(await broken.json()).toEqual({
      error: {
        code: "route_discovery_unavailable",
        type: "service_unavailable",
        reason: "local_runtime_unreadable",
      },
    });

    rmSync(join(root, "workloads"));
    const repaired = await catalog();
    expect(repaired.status).toBe(200);
    expect(repaired.headers.get("x-llamactl-route-readiness")).toBe("no_routes");
    expect(await repaired.json()).toEqual({ object: "list", data: [] });
  });
});

test("distinguishes a missing peer snapshot from legitimate no routes and recovers without restart", async () => {
  await withAgent(async (root, catalog) => {
    const empty = await catalog();
    expect(empty.status).toBe(200);
    expect(empty.headers.get("x-llamactl-route-readiness")).toBe("no_routes");

    writeFileSync(
      join(root, "kubeconfig.yaml"),
      stringify({
        apiVersion: "llamactl/v1",
        kind: "Config",
        currentContext: "default",
        contexts: [{ name: "default", cluster: "home", user: "me", defaultNode: "local" }],
        clusters: [
          {
            name: "home",
            nodes: [
              { name: "local", endpoint: "inproc://local" },
              { name: "peer", endpoint: "https://peer.test:7843" },
            ],
          },
        ],
        users: [{ name: "me", token: "test-token" }],
      }),
    );
    const missing = await catalog();
    expect(missing.status).toBe(503);
    expect(await missing.json()).toMatchObject({
      error: { code: "route_discovery_unavailable", reason: "peer_snapshots_unavailable" },
    });

    const declared = await catalog("declared");
    expect(declared.status).toBe(200);
    expect(await declared.json()).toMatchObject({ object: "list", data: [] });

    openaiProxy.setPeerSnapshots(
      new Map([
        [
          "peer",
          {
            workloads: [{ modelId: "ready-peer", port: 8086 }],
            pressure: "NORMAL",
            fetchedAt: Date.now(),
          },
        ],
      ]),
    );
    const ready = await catalog();
    expect(ready.status).toBe(200);
    expect(ready.headers.get("x-llamactl-route-readiness")).toBe("ready");
    expect(await ready.json()).toMatchObject({ data: [{ id: "ready-peer" }] });

    rmSync(join(root, "kubeconfig.yaml"));
    const vanished = await catalog();
    expect(vanished.status).toBe(503);
    expect(await vanished.json()).toMatchObject({
      error: { code: "route_discovery_unavailable", reason: "peer_config_unreadable" },
    });

    writeFileSync(join(root, "kubeconfig.yaml"), "not valid config");
    const invalid = await catalog();
    expect(invalid.status).toBe(503);
    expect(await invalid.json()).toMatchObject({
      error: { code: "route_discovery_unavailable", reason: "peer_config_unreadable" },
    });
  }, true);
});

test("a catalog request rejoins discovery when a pinned peer returns between scheduled polls", async () => {
  await withAgent(async (root, catalog) => {
    expect(await (await catalog()).json()).toEqual({ object: "list", data: [] });
    const cert = await generateSelfSignedCert({
      dir: root,
      commonName: "127.0.0.1",
      hostnames: ["127.0.0.1"],
    });
    let snapshots = 0;
    const peer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(cert.certPath), key: Bun.file(cert.keyPath) },
      fetch(req) {
        if (
          new URL(req.url).pathname !== "/v1/fleet/snapshot" ||
          req.headers.get("authorization") !== "Bearer pinned-peer-token"
        ) {
          return new Response(null, { status: 401 });
        }
        snapshots++;
        return Response.json({
          workloads: [
            { models: ["recovered-peer"], endpoint: "http://127.0.0.1:8086", reachable: true },
          ],
        });
      },
    });
    try {
      writeFileSync(
        join(root, "kubeconfig.yaml"),
        stringify({
          apiVersion: "llamactl/v1",
          kind: "Config",
          currentContext: "default",
          contexts: [{ name: "default", cluster: "home", user: "me", defaultNode: "local" }],
          clusters: [
            {
              name: "home",
              nodes: [
                { name: "local", endpoint: "inproc://local" },
                {
                  name: "peer",
                  endpoint: peer.url.origin,
                  certificate: cert.certPem,
                  certificateFingerprint: cert.fingerprint,
                },
              ],
            },
          ],
          users: [{ name: "me", token: "pinned-peer-token" }],
        }),
      );
      const results = await Promise.all([catalog(), catalog()]);
      for (const recovered of results) {
        expect(recovered.status).toBe(200);
        expect(await recovered.json()).toMatchObject({ data: [{ id: "recovered-peer" }] });
      }
      expect(snapshots).toBe(1);
    } finally {
      await peer.stop(true);
    }
  }, true);
});
