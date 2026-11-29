import { resolveToken } from "@llamactl/core/config/kubeconfig";
import { callViaTunnelRelay } from "@llamactl/core/tunnel-relay";

import type { AggregatorPeer } from "./aggregator.js";
import type { FleetSnapshotEntry } from "./types.js";

import { assertPeerPinned } from "./peer-pinning.js";

interface PeerFetchResult {
  statusCode: number;
  body: string;
}

export interface PeerFetchOptions {
  timeoutMs?: number;
}

const DEFAULT_PEER_FETCH_TIMEOUT_MS = 8_000;
const loggedTokenWarnings = new Set<string>();

// #367: the supervisor's direct pull must not buffer an unbounded peer body, so
// every 200 response is read under a hard byte cap. Mirrors the agent poller's
// PEER_SNAPSHOT_MAX_BODY_BYTES (#977).
export const PEER_FETCH_MAX_BODY_BYTES = 2 * 1024 * 1024;

function resolvedPeerToken(peer: AggregatorPeer): string | undefined {
  if (peer.token) return peer.token;
  if (!peer.tokenRef) return undefined;
  try {
    return resolveToken({ name: peer.id, tokenRef: peer.tokenRef });
  } catch (err) {
    const key = `${peer.id}:${peer.endpoint}`;
    if (!loggedTokenWarnings.has(key)) {
      console.warn(`unable to resolve token for peer '${peer.id}': ${(err as Error).message}`);
      loggedTokenWarnings.add(key);
    }
    return undefined;
  }
}

function resolvedTunnelRelayToken(peer: AggregatorPeer): string {
  if (peer.tunnelRelayToken) return peer.tunnelRelayToken;
  if (!peer.tunnelRelayTokenRef) {
    throw new Error(`peer ${peer.id} has tunnelPreferred=true but no tunnel relay bearer set`);
  }
  return resolveToken({ name: peer.id, tokenRef: peer.tunnelRelayTokenRef });
}

async function requestViaTunnel(peer: AggregatorPeer, timeoutMs: number): Promise<PeerFetchResult> {
  const centralUrl = peer.tunnelCentralUrl;
  if (!centralUrl) {
    throw new Error(
      `peer ${peer.id} has tunnelPreferred=true but no tunnelCentralUrl set; cannot route via reverse tunnel`,
    );
  }
  const result = await callViaTunnelRelay({
    centralUrl,
    nodeName: peer.tunnelNodeName ?? peer.id,
    method: "fleetSnapshot",
    input: undefined,
    bearer: resolvedTunnelRelayToken(peer),
    type: "query",
    timeoutMs,
    ...(peer.tunnelCentralCertificate ? { pinnedCa: peer.tunnelCentralCertificate } : {}),
    ...(peer.tunnelCentralFingerprint
      ? { expectedFingerprint: peer.tunnelCentralFingerprint }
      : {}),
  });
  return {
    statusCode: result === null ? 204 : 200,
    body: JSON.stringify(result),
  };
}

async function readBoundedText(res: Response, maxBytes: number, peerId: string): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    // Reject before buffering anything; cancelling stops the transfer.
    await res.body?.cancel().catch(() => undefined);
    throw new Error(
      `peer ${peerId} snapshot declares ${String(declared)} bytes, cap is ${String(maxBytes)}`,
    );
  }
  if (res.body === null) return "";

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
        break;
      }
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        throw new Error(`peer ${peerId} snapshot exceeded ${String(maxBytes)} bytes`);
      }
      chunks.push(chunk.value);
    }
  } finally {
    // A stream that ran to completion must not be cancelled; anything else (over
    // cap, error, abort) must release the connection for the next tick.
    if (!done) await reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function requestDirect(peer: AggregatorPeer, timeoutMs: number): Promise<PeerFetchResult> {
  // Enforce fail-closed pinning BEFORE building headers so the bearer
  // is structurally unable to leave the process over an unpinned TLS
  // connection or against a stored cert that doesn't match its
  // pinned fingerprint.
  assertPeerPinned(peer);
  const headers: Record<string, string> = {};
  const token = resolvedPeerToken(peer);
  if (token) headers["authorization"] = `Bearer ${token}`;
  const target = new URL("/v1/fleet/snapshot", peer.endpoint);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  // Read through a closure: the timer callback is the only writer and control-flow
  // analysis would otherwise pin `timedOut` to its initial value in the catch.
  const didTimeOut = (): boolean => timedOut;
  const init: RequestInit & { tls?: { ca: string; serverName?: string } } = {
    method: "GET",
    signal: controller.signal,
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(peer.certificate
      ? {
          tls: {
            ca: peer.certificate,
            ...(peer.tlsServerName !== undefined ? { serverName: peer.tlsServerName } : {}),
          },
        }
      : {}),
  };
  try {
    const res = await fetch(target.toString(), init);
    if (res.status !== 200) {
      // Reading an error body would buffer it, and discarding without cancelling
      // leaves Bun transferring it after this tick.
      await res.body?.cancel().catch(() => undefined);
      return { statusCode: res.status, body: "" };
    }
    return {
      statusCode: 200,
      body: await readBoundedText(res, PEER_FETCH_MAX_BODY_BYTES, peer.id),
    };
  } catch (err) {
    // Only the timer marks a timeout, so an over-cap read is never relabelled.
    if (didTimeOut()) {
      throw new Error(`peer ${peer.id} snapshot timed out after ${String(timeoutMs)}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function doRequest(
  peer: AggregatorPeer,
  opts: PeerFetchOptions = {},
): Promise<PeerFetchResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PEER_FETCH_TIMEOUT_MS;
  if (peer.tunnelPreferred === true) return await requestViaTunnel(peer, timeoutMs);
  return await requestDirect(peer, timeoutMs);
}

export function createPeerFetch(
  peer: AggregatorPeer,
  opts: PeerFetchOptions = {},
): () => Promise<FleetSnapshotEntry | null> {
  return async () => {
    const result = await doRequest(peer, opts);
    if (result.statusCode === 204) return null;
    if (result.statusCode !== 200) {
      throw new Error(`peer ${peer.id} returned ${String(result.statusCode)}`);
    }
    return JSON.parse(result.body) as FleetSnapshotEntry;
  };
}
