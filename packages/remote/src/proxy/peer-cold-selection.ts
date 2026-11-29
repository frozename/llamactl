import type { routingCatalog } from "@llamactl/core";
import type { PeerNode } from "@llamactl/core/config/peers";
import type { PeerSnapshot } from "@llamactl/core/workloadRuntime";

import { PEER_ROUTE_STALE_MS } from "@llamactl/core/workloadRuntime";

import { peerDeclarationIdentity } from "../server/peer-declaration-denials.js";

type Declaration = routingCatalog.PeerDeclarationProvenanceV1["entries"][number];

export function selectPeerColdOwner(
  model: string,
  peers: readonly PeerNode[],
  snapshots: ReadonlyMap<string, PeerSnapshot>,
  now: number,
  state: "cold" | "ready" = "cold",
): Declaration | undefined {
  const configured = new Set(peers.map((peer) => peer.id));
  if (configured.size !== peers.length || [...snapshots.keys()].some((id) => !configured.has(id))) {
    return undefined;
  }
  let owner: Declaration | undefined;
  for (const peer of peers) {
    const snapshot = snapshots.get(peer.id);
    if (
      snapshot === undefined ||
      !snapshotIsFresh(snapshot, now) ||
      snapshot.declarationIdentity !== peerDeclarationIdentity(peer)
    )
      return undefined;
    const routes = snapshot.workloads.filter((workload) => workload.modelId === model);
    const declarations = snapshot.declaredProvenance?.entries.filter((entry) => entry.id === model);
    const candidate = declarations?.[0];
    if (candidate === undefined) {
      const nonOwner = snapshot.unmanagedPeerInventory;
      const noDeclaration =
        snapshot.declaredInventory?.ownerNodeId === peer.id ||
        (nonOwner?.nodeId === peer.id && !nonOwner.routeAliases.includes(model));
      if (
        !noDeclaration ||
        routes.length > 0 ||
        snapshot.declaredDenials?.aliases.has(model) === true
      )
        return undefined;
      continue;
    }
    if (
      owner !== undefined ||
      declarations?.length !== 1 ||
      candidate.ownerNodeId !== peer.id ||
      candidate.kind !== "ModelRun" ||
      candidate.state !== state ||
      !provedState(state, routes.length, candidate.deploymentEpoch)
    )
      return undefined;
    owner = candidate;
  }
  return owner;
}

function provedState(state: "cold" | "ready", routes: number, epoch: string | undefined): boolean {
  return state === "cold" ? routes === 0 : routes === 1 && /^[a-f0-9]{64}$/u.test(epoch ?? "");
}

function snapshotIsFresh(snapshot: PeerSnapshot, now: number): boolean {
  const age = now - snapshot.fetchedAt;
  return (
    Number.isFinite(age) &&
    age >= 0 &&
    age <= PEER_ROUTE_STALE_MS &&
    snapshot.pressure === "NORMAL" &&
    snapshot.declaredDenials?.saturated !== true
  );
}
