import type { PeerNode } from "@llamactl/core/config/peers";
import type { PeerSnapshot } from "@llamactl/core/workloadRuntime";

import { createProxy } from "../../src/proxy/create-proxy.js";
import { mkdirSync, readFileSync, writeFileSync } from "../../src/safe-fs.js";
import { hashToken } from "../../src/server/auth.js";
import {
  type PeerDeclarationHistory,
  recordPeerDeclarationDenials,
} from "../../src/server/peer-declaration-denials.js";
import { __peerSnapshotInternals } from "../../src/server/peer-snapshot-poller.js";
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
const denials: PeerDeclarationHistory = new Map();
const gateway = createProxy({
  env: { LLAMACTL_UNIFIED_PROXY: "1" },
  nodeId: "fixture-counted-gateway",
  peers,
  peerSnapshots: snapshots,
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
    const now = Date.now();
    const polled = await Promise.all(
      peers.map(async (peer) => ({
        id: peer.id,
        snapshot: await __peerSnapshotInternals.fetchPeerSnapshot(peer, now),
      })),
    );
    snapshots.clear();
    for (const { id, snapshot } of polled) {
      if (snapshot !== null) snapshots.set(id, snapshot);
    }
    recordPeerDeclarationDenials(denials, peers, new Set(), snapshots);
    return await gateway.handleRequest(req);
  },
});
writeFileSync(fixture.resultPath, server.url.origin);
