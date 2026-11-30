// Pins for frozename/llamactl#335 — the shared fleet-snapshot plumbing behind
// `workload status --metrics` and `workload top`: gather order (local first, then
// peers in readPeers order), per-peer failure isolation, the per-node latest-by-ts
// merge with first-wins on an equal ts, the cross-node sampledAt tie-break that must
// never read a superseded snapshot, and the default sleep's abort short-circuit.
// Everything runs on injected deps: no journal, no network, no timers.

import type { PeerNode } from "@llamactl/core/config/peers";
import type { EngineThroughputSnapshot, FleetSnapshotEntry } from "@llamactl/fleet-supervisor";

import { describe, expect, test } from "bun:test";

import {
  findThroughputMatch,
  gatherSnapshots,
  latestSnapshotByNode,
  type ResolvedWorkloadStatusDeps,
  resolveWorkloadStatusDeps,
  type ThroughputMatch,
} from "../src/commands/workload-snapshots.js";

const WORKLOAD = "w1";
const OTHER_WORKLOAD = "other";

const LOCAL_NODE = "local";
const NODE_A = "node-a";
const NODE_B = "node-b";

const TS_EARLY = "2026-11-01T09:00:00.000Z";
const TS_LATE = "2026-11-01T10:00:00.000Z";

const SAMPLED_EARLY = "2026-11-01T09:30:00.000Z";
const SAMPLED_MID = "2026-11-01T10:00:00.000Z";
const SAMPLED_LATE = "2026-11-01T10:30:00.000Z";

// A sleep argument far past any runner timeout: the aborted path must resolve
// without scheduling anything, so its value is never waited on.
const NEVER_MS = 60_000;

const PEER_A: PeerNode = { id: NODE_A, endpoint: "https://a.invalid" };
const PEER_B: PeerNode = { id: NODE_B, endpoint: "https://b.invalid" };

function throughput(
  revision: string,
  sampledAt: string,
  workload: string = WORKLOAD,
): EngineThroughputSnapshot {
  return {
    workload,
    revision,
    sampledAt,
    metrics: { available: true },
    slots: { available: true },
    stats: null,
  };
}

function snapshot(
  ts: string,
  node: string,
  engineThroughput: EngineThroughputSnapshot[] = [],
): FleetSnapshotEntry {
  return {
    kind: "fleet-snapshot",
    ts,
    node,
    node_mem: {
      free_mb: 16384,
      active_mb: 8192,
      inactive_mb: 4096,
      wired_mb: 2048,
      compressor_mb: 1024,
      swap_in: 0,
      swap_out: 0,
    },
    workloads: [],
    ...(engineThroughput.length === 0 ? {} : { engineThroughput }),
  };
}

function fixedPeerSnapshot(
  peerSnapshot: FleetSnapshotEntry,
): () => Promise<FleetSnapshotEntry | null> {
  return (): Promise<FleetSnapshotEntry | null> => Promise.resolve(peerSnapshot);
}

function gatherDeps(
  local: FleetSnapshotEntry | null,
  peers: readonly PeerNode[],
  fetchPeerSnapshot: (peer: PeerNode) => Promise<FleetSnapshotEntry | null> = () =>
    Promise.resolve(null),
): ResolvedWorkloadStatusDeps {
  return resolveWorkloadStatusDeps({
    readLocalSnapshot: (): Promise<FleetSnapshotEntry | null> => Promise.resolve(local),
    readPeers: (): PeerNode[] => [...peers],
    fetchPeerSnapshot,
  });
}

function nodesOf(snapshots: readonly FleetSnapshotEntry[]): string[] {
  return snapshots.map((row) => row.node);
}

function requireMatch(snapshots: readonly FleetSnapshotEntry[], name: string): ThroughputMatch {
  const match = findThroughputMatch(snapshots, name);
  if (match === null) {
    throw new Error(`expected a throughput match for ${name}`);
  }
  return match;
}

describe("gatherSnapshots", () => {
  test("returns the local snapshot first, then each peer in readPeers order", async () => {
    const gathered = await gatherSnapshots(
      gatherDeps(snapshot(TS_LATE, LOCAL_NODE), [PEER_A, PEER_B], (peer) =>
        Promise.resolve(snapshot(TS_EARLY, peer.id)),
      ),
    );

    expect(nodesOf(gathered)).toEqual([LOCAL_NODE, NODE_A, NODE_B]);
  });

  test("drops a null local snapshot and keeps the peer rows in order", async () => {
    const gathered = await gatherSnapshots(
      gatherDeps(null, [PEER_A, PEER_B], (peer) => Promise.resolve(snapshot(TS_EARLY, peer.id))),
    );

    expect(nodesOf(gathered)).toEqual([NODE_A, NODE_B]);
  });

  test("drops a peer that reports no snapshot", async () => {
    const gathered = await gatherSnapshots(
      gatherDeps(snapshot(TS_LATE, LOCAL_NODE), [PEER_A, PEER_B], (peer) =>
        peer.id === NODE_B ? Promise.resolve(null) : Promise.resolve(snapshot(TS_EARLY, peer.id)),
      ),
    );

    expect(nodesOf(gathered)).toEqual([LOCAL_NODE, NODE_A]);
  });

  test("skips a peer whose fetch rejects, still fetching every peer once", async () => {
    const attempted: string[] = [];
    const gathered = await gatherSnapshots(
      gatherDeps(snapshot(TS_LATE, LOCAL_NODE), [PEER_A, PEER_B], (peer) => {
        attempted.push(peer.id);
        if (peer.id === NODE_A) {
          return Promise.reject(new Error("peer unreachable"));
        }
        return Promise.resolve(snapshot(TS_EARLY, peer.id));
      }),
    );

    expect(attempted).toEqual([NODE_A, NODE_B]);
    expect(nodesOf(gathered)).toEqual([LOCAL_NODE, NODE_B]);
  });

  test("keeps one row per source so the per-node merge picks the newest ts", async () => {
    const older = snapshot(TS_EARLY, LOCAL_NODE, [throughput("rev-older", SAMPLED_EARLY)]);
    const newer = snapshot(TS_LATE, LOCAL_NODE, [throughput("rev-newer", SAMPLED_LATE)]);

    const gathered = await gatherSnapshots(gatherDeps(older, [PEER_A], fixedPeerSnapshot(newer)));

    expect(gathered).toHaveLength(2);
    expect(latestSnapshotByNode(gathered).get(LOCAL_NODE)).toBe(newer);
  });
});

describe("latestSnapshotByNode", () => {
  test("keeps the first snapshot when one node reports two with the same ts", () => {
    const first = snapshot(TS_LATE, NODE_A, [throughput("rev-first", SAMPLED_LATE)]);
    const second = snapshot(TS_LATE, NODE_A, [throughput("rev-second", SAMPLED_EARLY)]);

    const latest = latestSnapshotByNode([first, second]);

    expect(latest.get(NODE_A)).toBe(first);
    expect(latest.get(NODE_A)?.engineThroughput?.[0]?.revision).toBe("rev-first");
  });

  test("keeps the newer ts when the older snapshot is read last", () => {
    const late = snapshot(TS_LATE, NODE_A, [throughput("rev-late", SAMPLED_LATE)]);
    const early = snapshot(TS_EARLY, NODE_A, [throughput("rev-early", SAMPLED_EARLY)]);

    expect(latestSnapshotByNode([late, early]).get(NODE_A)).toBe(late);
  });

  test("tracks every node independently in first-seen node order", () => {
    const aEarly = snapshot(TS_EARLY, NODE_A);
    const bEarly = snapshot(TS_EARLY, NODE_B);
    const aLate = snapshot(TS_LATE, NODE_A);

    const latest = latestSnapshotByNode([aEarly, bEarly, aLate]);

    expect([...latest.keys()]).toEqual([NODE_A, NODE_B]);
    expect(latest.get(NODE_A)).toBe(aLate);
    expect(latest.get(NODE_B)).toBe(bEarly);
  });

  test("returns an empty map for no snapshots", () => {
    expect(latestSnapshotByNode([]).size).toBe(0);
  });
});

describe("findThroughputMatch", () => {
  test("keeps the first-seen node when two nodes report the same sampledAt", () => {
    const a = snapshot(TS_LATE, NODE_A, [throughput("rev-a", SAMPLED_MID)]);
    const b = snapshot(TS_LATE, NODE_B, [throughput("rev-b", SAMPLED_MID)]);

    const match = requireMatch([a, b], WORKLOAD);

    expect(match.node).toBe(NODE_A);
    expect(match.entry.revision).toBe("rev-a");
  });

  test("keeps the first entry when one snapshot repeats a workload at the same sampledAt", () => {
    const one = snapshot(TS_LATE, NODE_A, [
      throughput("rev-first", SAMPLED_MID),
      throughput("rev-second", SAMPLED_MID),
    ]);

    expect(requireMatch([one], WORKLOAD).entry.revision).toBe("rev-first");
  });

  test("prefers a later sampledAt from a later-seen node and reports its own snapshot ts", () => {
    const a = snapshot(TS_LATE, NODE_A, [throughput("rev-a", SAMPLED_EARLY)]);
    const b = snapshot(TS_EARLY, NODE_B, [throughput("rev-b", SAMPLED_LATE)]);

    const match = requireMatch([a, b], WORKLOAD);

    expect(match.node).toBe(NODE_B);
    expect(match.snapshotTs).toBe(TS_EARLY);
    expect(match.entry.sampledAt).toBe(SAMPLED_LATE);
  });

  test("ignores a superseded snapshot whose own sampledAt is the freshest in the fleet", () => {
    const superseded = snapshot(TS_EARLY, NODE_A, [throughput("rev-superseded", SAMPLED_LATE)]);
    const current = snapshot(TS_LATE, NODE_A, [throughput("rev-current", SAMPLED_EARLY)]);
    const other = snapshot(TS_EARLY, NODE_B, [throughput("rev-other", SAMPLED_MID)]);

    const match = requireMatch([superseded, other, current], WORKLOAD);

    expect(match.node).toBe(NODE_B);
    expect(match.snapshotTs).toBe(TS_EARLY);
    expect(match.entry.revision).toBe("rev-other");
    expect(match.entry.sampledAt).toBe(SAMPLED_MID);
  });

  test("reports a node's current snapshot, not the one it superseded", () => {
    const superseded = snapshot(TS_EARLY, NODE_A, [throughput("rev-superseded", SAMPLED_LATE)]);
    const current = snapshot(TS_LATE, NODE_A, [throughput("rev-current", SAMPLED_MID)]);

    const match = requireMatch([superseded, current], WORKLOAD);

    expect(match.node).toBe(NODE_A);
    expect(match.snapshotTs).toBe(TS_LATE);
    expect(match.entry.revision).toBe("rev-current");
  });

  test("returns null when no row names the workload", () => {
    const a = snapshot(TS_LATE, NODE_A, [throughput("rev-a", SAMPLED_LATE, OTHER_WORKLOAD)]);

    expect(findThroughputMatch([a], WORKLOAD)).toBeNull();
  });

  test("returns null when the snapshots carry no engineThroughput field", () => {
    expect(findThroughputMatch([snapshot(TS_LATE, NODE_A)], WORKLOAD)).toBeNull();
  });
});

describe("resolveWorkloadStatusDeps", () => {
  test('omits the "signal" key entirely when no signal is injected', () => {
    const resolved = resolveWorkloadStatusDeps({ readPeers: (): PeerNode[] => [] });

    expect("signal" in resolved).toBe(false);
    expect(Object.hasOwn(resolved, "signal")).toBe(false);
    expect(resolved.signal).toBeUndefined();
  });

  test('carries an injected signal under the "signal" key', () => {
    const signal = new AbortController().signal;

    const resolved = resolveWorkloadStatusDeps({ signal });

    expect(Object.hasOwn(resolved, "signal")).toBe(true);
    expect(resolved.signal).toBe(signal);
  });

  test("keeps every injected dependency verbatim", () => {
    const readLocalSnapshot = (): Promise<FleetSnapshotEntry | null> => Promise.resolve(null);
    const readPeers = (): PeerNode[] => [];
    const fetchPeerSnapshot = (): Promise<FleetSnapshotEntry | null> => Promise.resolve(null);
    const sleep = (): Promise<void> => Promise.resolve();
    const now = (): Date => new Date("2026-11-01T12:00:00.000Z");

    const resolved = resolveWorkloadStatusDeps({
      readLocalSnapshot,
      readPeers,
      fetchPeerSnapshot,
      sleep,
      now,
      isTTY: true,
    });

    expect(resolved.readLocalSnapshot).toBe(readLocalSnapshot);
    expect(resolved.readPeers).toBe(readPeers);
    expect(resolved.fetchPeerSnapshot).toBe(fetchPeerSnapshot);
    expect(resolved.sleep).toBe(sleep);
    expect(resolved.now).toBe(now);
    expect(resolved.isTTY).toBe(true);
  });

  test("supplies a default sleep when none is injected", () => {
    const resolved = resolveWorkloadStatusDeps({});

    expect(typeof resolved.sleep).toBe("function");
  });

  test("the default sleep resolves at once when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { sleep } = resolveWorkloadStatusDeps({});
    const pending: Promise<void> = sleep(NEVER_MS, controller.signal);

    const settled: boolean = await pending.then((): boolean => true);

    expect(settled).toBe(true);
  });
});
