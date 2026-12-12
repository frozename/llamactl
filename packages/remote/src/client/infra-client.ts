import type { PeerNode } from "@llamactl/core/config/peers";

import { loadConfig, resolveToken } from "@llamactl/core/config/kubeconfig";
import { LOCAL_NODE_ENDPOINT } from "@llamactl/core/config/schema";
import { createTRPCClient, type TRPCClient } from "@trpc/client";

import type { AppRouter } from "../router.js";

import { readBoundedJson } from "../workload/bounded-json.js";
import { buildPinnedLinks, makePinnedFetch } from "./links.js";
import { createNodeClient } from "./node-client.js";

// #367 mirrors PEER_SNAPSHOT_MAX_BODY_BYTES in server/peer-snapshot-poller.ts and
// PEER_FETCH_MAX_BODY_BYTES in fleet-supervisor; declared locally so the CLI infra
// client never imports the server poller's module graph. The rollout health poll
// parses the peer snapshot on every tick, so its decode allocation is bounded by bytes.
export const INFRA_HEALTH_SNAPSHOT_MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface InfraClient {
  install(args: {
    pkg: string;
    version: string;
    tarballUrl: string;
    sha256: string;
    activate: boolean;
    skipIfPresent: boolean;
  }): Promise<void>;
  activate(args: { pkg: string; version: string }): Promise<void>;
  pollHealth(opts: { timeoutMs: number; pollIntervalMs: number }): Promise<"healthy" | "timeout">;
}

function resolvedPeerToken(peer: PeerNode): string | undefined {
  if (peer.token) return peer.token;
  if (!peer.tokenRef) return undefined;
  try {
    return resolveToken({ name: peer.id, tokenRef: peer.tokenRef });
  } catch {
    return undefined;
  }
}

function remoteClient(peer: PeerNode): TRPCClient<AppRouter> {
  const token = resolvedPeerToken(peer);
  return createTRPCClient<AppRouter>({
    links: buildPinnedLinks(
      {
        name: peer.id,
        endpoint: peer.endpoint,
        certificate: peer.certificate,
        tlsServerName: peer.tlsServerName,
        certificateFingerprint: peer.fingerprint,
      },
      token ?? "",
      makePinnedFetch,
    ),
  });
}

function localNodeClient(peer: PeerNode): ReturnType<typeof createNodeClient> {
  const config = loadConfig();
  if (
    !config.clusters.some((cluster) =>
      cluster.nodes.some((candidate) => candidate.name === peer.id),
    )
  ) {
    throw new Error(`local peer '${peer.id}' not found in kubeconfig`);
  }
  return createNodeClient(config, { nodeName: peer.id });
}

function isLocalPeer(peer: PeerNode): boolean {
  return peer.endpoint === LOCAL_NODE_ENDPOINT || peer.endpoint.startsWith("inproc://");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function snapshotIsHealthy(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const workloads = value["workloads"];
  if (!Array.isArray(workloads) || workloads.length === 0) return false;
  return workloads.every((workload) => isPlainObject(workload) && workload["reachable"] === true);
}

function snapshotFetch(
  peer: PeerNode,
): () => Promise<Awaited<ReturnType<InfraClient["pollHealth"]>>> {
  const token = resolvedPeerToken(peer);
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  const pinnedFetch = makePinnedFetch({
    name: peer.id,
    endpoint: peer.endpoint,
    certificate: peer.certificate,
    tlsServerName: peer.tlsServerName,
    certificateFingerprint: peer.fingerprint,
  });
  const target = new URL("/v1/fleet/snapshot", peer.endpoint);
  return async () => {
    const res = await pinnedFetch(
      target,
      Object.keys(headers).length ? { method: "GET", headers } : { method: "GET" },
    );
    if (res.status === 204) {
      await res.body?.cancel().catch(() => undefined);
      return "timeout";
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`peer ${peer.id} returned ${String(res.status)}`);
    }
    // An over-cap or undecodable snapshot is simply not healthy on this tick: the
    // poll keeps going until the deadline instead of buffering the whole body.
    const read = await readBoundedJson(res, INFRA_HEALTH_SNAPSHOT_MAX_BODY_BYTES);
    if (!read.ok) return "timeout";
    return snapshotIsHealthy(read.value) ? "healthy" : "timeout";
  };
}

export function makeInfraClient(peer: PeerNode): InfraClient {
  if (isLocalPeer(peer)) {
    const client = localNodeClient(peer);
    return {
      install: async (args): Promise<void> => {
        await client.infraInstall.mutate(args);
      },
      activate: async (args): Promise<void> => {
        await client.infraActivate.mutate(args);
      },
      pollHealth: async (opts): Promise<"healthy" | "timeout"> => {
        const probe = snapshotFetch(peer);
        const start = Date.now();
        while (Date.now() - start <= opts.timeoutMs) {
          if ((await probe()) === "healthy") return "healthy";
          await new Promise((resolve) => setTimeout(resolve, opts.pollIntervalMs));
        }
        return "timeout";
      },
    };
  }

  const client = remoteClient(peer);
  return {
    install: async (args): Promise<void> => {
      await client.infraInstall.mutate(args);
    },
    activate: async (args): Promise<void> => {
      await client.infraActivate.mutate(args);
    },
    pollHealth: async (opts): Promise<"healthy" | "timeout"> => {
      const probe = snapshotFetch(peer);
      const start = Date.now();
      while (Date.now() - start <= opts.timeoutMs) {
        if ((await probe()) === "healthy") return "healthy";
        await new Promise((resolve) => setTimeout(resolve, opts.pollIntervalMs));
      }
      return "timeout";
    },
  };
}
