import type { PeerNode } from "@llamactl/core/config/peers";
import type { PeerSnapshot } from "@llamactl/core/workloadRuntime";

import { createProxy } from "../../src/proxy/create-proxy.js";
import { readFileSync, writeFileSync } from "../../src/safe-fs.js";
import {
  type PeerDeclarationHistory,
  recordPeerDeclarationDenials,
} from "../../src/server/peer-declaration-denials.js";
import { __peerSnapshotInternals } from "../../src/server/peer-snapshot-poller.js";

const fixture = (await Bun.stdin.json()) as {
  peer: PeerNode;
  peerCredential: string;
  clientToken: string;
  model: string;
  certPath: string;
  keyPath: string;
  resultPath: string;
};
const peers = [fixture.peer];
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
    const snapshot = await __peerSnapshotInternals.fetchPeerSnapshot(fixture.peer, Date.now());
    snapshots.clear();
    if (snapshot !== null) snapshots.set(fixture.peer.id, snapshot);
    recordPeerDeclarationDenials(denials, peers, new Set(), snapshots);
    return await gateway.handleRequest(req);
  },
});
writeFileSync(fixture.resultPath, server.url.origin);
