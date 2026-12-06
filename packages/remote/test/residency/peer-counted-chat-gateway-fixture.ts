import type { PeerNode } from "@llamactl/core/config/peers";
import type { PeerSnapshot } from "@llamactl/core/workloadRuntime";

import { atomicWriteFileSync } from "../../src/atomic-write.js";
import { createProxy } from "../../src/proxy/create-proxy.js";
import { mkdirSync, readFileSync } from "../../src/safe-fs.js";
import { hashToken } from "../../src/server/auth.js";
import { startPeerSnapshotPoller } from "../../src/server/peer-snapshot-poller.js";
import { startAgentServer } from "../../src/server/serve.js";

const fixture = (await Bun.stdin.json()) as {
  peer: PeerNode;
  peerCredential: string;
  clientToken: string;
  model: string;
  certPath: string;
  keyPath: string;
  resultPath: string;
};
const unmanagedId = "fixture-unmanaged-peer";
const unmanagedToken = crypto.randomUUID();
const runtime = process.env["LOCAL_AI_RUNTIME_DIR"];
const desired = process.env["LLAMACTL_WORKLOADS_DIR"];
if (runtime === undefined || desired === undefined) throw new Error("Missing fixture directories");
mkdirSync(runtime, { recursive: true });
mkdirSync(desired, { recursive: true });
const unmanaged = startAgentServer({
  nodeName: unmanagedId,
  tokenHash: hashToken(unmanagedToken),
  tls: { certPath: fixture.certPath, keyPath: fixture.keyPath },
  advertiseMdns: false,
  unmanagedPeerInventory: true,
});
const peers = [
  fixture.peer,
  {
    id: unmanagedId,
    endpoint: unmanaged.url,
    token: unmanagedToken,
    certificate: readFileSync(fixture.certPath, "utf8"),
    ...(unmanaged.fingerprint === null ? {} : { fingerprint: unmanaged.fingerprint }),
  },
];
const snapshots = new Map<string, PeerSnapshot>();
const initial = Promise.withResolvers<undefined>();
const poller = startPeerSnapshotPoller({
  listPeersFn: () => peers,
  publish(next) {
    snapshots.clear();
    for (const [id, snapshot] of next) snapshots.set(id, snapshot);
    initial.resolve(undefined);
  },
});
await initial.promise;
const gateway = createProxy({
  env: { LLAMACTL_UNIFIED_PROXY: "1" },
  nodeId: "fixture-counted-gateway",
  peers,
  peerSnapshots: snapshots,
  refreshPeerSnapshots: poller.refresh,
  peerCold: {
    models: [fixture.model],
    credentialFor: () => fixture.peerCredential,
    countedChat: [{ ownerNodeId: fixture.peer.id, model: fixture.model, functionTools: true }],
  },
});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  tls: { cert: readFileSync(fixture.certPath, "utf8"), key: readFileSync(fixture.keyPath, "utf8") },
  async fetch(req) {
    if (req.headers.get("authorization") !== `Bearer ${fixture.clientToken}`) {
      return new Response(null, { status: 401 });
    }
    return await gateway.handleRequest(req);
  },
});
atomicWriteFileSync(fixture.resultPath, server.url.origin);
