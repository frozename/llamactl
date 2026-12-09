// Part of #335: edge pins for `llamactl workload top` — argument refusals,
// interval resolution, row ordering, empty watch frames and cell formatting.
// Runs in-process against injected deps only: no timers, journal, network or
// engine access, and every watch-capable case carries an AbortController so
// even a mutated parse path stays hermetic and finite.

import type { PeerNode } from "@llamactl/core/config/peers";
import type {
  EngineThroughputSnapshot,
  FleetSnapshotEntry,
  WorkloadSnapshot,
  WorkloadThroughputStats,
} from "@llamactl/fleet-supervisor";

import { describe, expect, test } from "bun:test";

import { runWorkload } from "../src/commands/workload-status.js";
import {
  captureProcessStreams,
  parseJsonRecord,
  requireArrayField,
  requireRecord,
} from "./helpers.js";

const WORKLOAD = "w1";
const NODE = "local";
const SAMPLED_AT = "2026-11-01T10:00:30.000Z";
const NOW_ISO = "2026-11-01T12:00:00.000Z";
const SNAP_TS = "2026-11-01T10:00:31.000Z";
const USAGE = "Usage: llamactl workload top [--watch[=<seconds>]] [--json]\n";
const NO_SNAPSHOT_REASON = "no fleet snapshot found (is the fleet supervisor running?)";

const FULL_STATS: WorkloadThroughputStats = {
  workload: WORKLOAD,
  revision: "rev-a",
  sampleCount: 12,
  intervalCount: 11,
  counterResets: 1,
  firstSampleAt: "2026-11-01T09:55:00.000Z",
  lastSampleAt: "2026-11-01T10:00:30.000Z",
  decodeTokPerSec: { median: 45.1, p10: 42, p90: 48, count: 11 },
  prefillTokPerSec: { median: 589, p10: 174, p90: 600, count: 11 },
  decodeByBusySlots: {
    "3": { median: 34, p10: 33, p90: 35, count: 3 },
    "1": { median: 46, p10: 42, p90: 50, count: 4 },
  },
  meanBusySlots: 1.5,
  maxBusySlots: 3,
  meanRequestsProcessing: 1.5,
  deferredShare: 0.28,
  requestCount: 0,
  requestDecodeTokPerSec: null,
  requestPrefillTokPerSec: null,
  requestCachedPromptShare: null,
};

function throughputEntry(
  stats: WorkloadThroughputStats | null,
  overrides: { workload?: string; sampledAt?: string } = {},
): EngineThroughputSnapshot {
  return {
    workload: overrides.workload ?? WORKLOAD,
    revision: null,
    sampledAt: overrides.sampledAt ?? SAMPLED_AT,
    metrics: { available: true },
    slots: { available: true },
    stats,
  };
}

type SnapshotWorkload = Pick<WorkloadSnapshot, "name" | "kind">;

function fleetSnapshot(
  ts: string,
  engineThroughput?: EngineThroughputSnapshot[],
  node: string = NODE,
  workloads: SnapshotWorkload[] = [{ name: WORKLOAD, kind: "ModelHost" }],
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
    workloads: workloads.map((workload) => ({
      name: workload.name,
      kind: workload.kind,
      endpoint: "http://127.0.0.1:8000",
      priority: 50,
      rss_mb: null,
      request_rate_5m: null,
      error_rate_5m: 0,
      p50_ms: null,
      p95_ms: null,
      models: [],
      reachable: true,
      consecutiveErrors: 0,
    })),
    ...(engineThroughput === undefined ? {} : { engineThroughput }),
  };
}

function localSnapshot(): FleetSnapshotEntry {
  return fleetSnapshot(SNAP_TS, [throughputEntry(FULL_STATS)]);
}

interface HarnessDeps {
  local?: () => Promise<FleetSnapshotEntry | null>;
  peers?: PeerNode[];
  peerSnapshot?: (peer: PeerNode) => Promise<FleetSnapshotEntry | null>;
  abortOnSleep?: boolean;
  isTTY?: boolean;
}

interface HarnessResult {
  run: (args: string[]) => Promise<{ result: number; stdout: string; stderr: string }>;
  sleeps: number[];
  snapshotReads: () => number;
}

function harness(deps: HarnessDeps = {}): HarnessResult {
  const controller = new AbortController();
  const sleeps: number[] = [];
  const sleep = (ms: number): Promise<void> => {
    sleeps.push(ms);
    if (deps.abortOnSleep === true) controller.abort();
    return Promise.resolve();
  };
  let snapshotReads = 0;
  const run = async (args: string[]): Promise<{ result: number; stdout: string; stderr: string }> =>
    await captureProcessStreams(() =>
      runWorkload(["top", ...args], {
        readLocalSnapshot: (): Promise<FleetSnapshotEntry | null> => {
          snapshotReads += 1;
          return deps.local?.() ?? Promise.resolve(null);
        },
        readPeers: (): PeerNode[] => deps.peers ?? [],
        fetchPeerSnapshot: (peer: PeerNode): Promise<FleetSnapshotEntry | null> =>
          deps.peerSnapshot?.(peer) ?? Promise.resolve(null),
        sleep,
        now: (): Date => new Date(NOW_ISO),
        signal: controller.signal,
        isTTY: deps.isTTY ?? false,
      }),
    );
  return { run, sleeps, snapshotReads: (): number => snapshotReads };
}

describe("workload top edges", () => {
  test("E1: unknown flag reports usage and never reads a snapshot", async () => {
    const { run, snapshotReads } = harness();
    const { result, stdout, stderr } = await run(["--bogus"]);

    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`workload top: unknown flag --bogus\n${USAGE}`);
    expect(snapshotReads()).toBe(0);
  });

  test("E2: a positional argument is refused", async () => {
    const { run } = harness();
    const { result, stderr } = await run(["w1"]);

    expect(result).toBe(1);
    expect(stderr).toBe(`workload top: unexpected argument w1\n${USAGE}`);
  });

  test("E3: --watch and --json are mutually exclusive", async () => {
    for (const args of [
      ["--watch", "--json"],
      ["--json", "--watch=2"],
    ]) {
      const { run, sleeps, snapshotReads } = harness();
      const { result, stderr } = await run(args);

      expect(result).toBe(1);
      expect(stderr).toBe("workload top: --watch and --json are mutually exclusive\n");
      expect(sleeps).toEqual([]);
      expect(snapshotReads()).toBe(0);
    }
  });

  test("E4: invalid --watch values are refused", async () => {
    const cases: [string, string][] = [
      ["--watch=", ""],
      ["--watch=-1", "-1"],
      ["--watch=Infinity", "Infinity"],
    ];
    for (const [arg, raw] of cases) {
      const { run, sleeps } = harness();
      const { result, stderr } = await run([arg]);

      expect(result).toBe(1);
      expect(stderr).toBe(`workload top: invalid --watch value ${raw}\n`);
      expect(sleeps).toEqual([]);
    }
  });

  test("E5: interval resolution with a single frame", async () => {
    const cases: [string[], number][] = [
      [["--watch=3", "--watch"], 3000],
      [["--watch", "--watch=3"], 3000],
      [["--watch=1.5"], 1500],
      [["--watch=0.0015"], 2],
    ];
    for (const [args, expectedMs] of cases) {
      const { run, sleeps } = harness({
        local: () => Promise.resolve(localSnapshot()),
        abortOnSleep: true,
      });
      const { result } = await run(args);

      expect(result).toBe(0);
      expect(sleeps).toEqual([expectedMs]);
    }
  });

  test("E6: no ModelHost rows", async () => {
    const onlyModelRun = fleetSnapshot(SNAP_TS, undefined, NODE, [
      { name: "r1", kind: "ModelRun" },
    ]);
    const { run } = harness({ local: () => Promise.resolve(onlyModelRun) });

    const human = await run([]);
    expect(human.result).toBe(0);
    expect(human.stdout).toBe(
      `llamactl workload top  ${NOW_ISO}  (1 node snapshot(s))\n` +
        "no ModelHost workloads in the fleet snapshot\n",
    );

    const json = await run(["--json"]);
    expect(json.result).toBe(0);
    const record = parseJsonRecord(json.stdout);
    expect(record["snapshots"]).toBe(1);
    expect(requireArrayField(record, "rows")).toEqual([]);
  });

  test("E7: engineThroughput adds a row with no ModelHost workload", async () => {
    const snapshot = fleetSnapshot(
      SNAP_TS,
      [throughputEntry(FULL_STATS, { workload: "orphan" })],
      NODE,
      [],
    );
    const { run } = harness({ local: () => Promise.resolve(snapshot) });

    const { result, stdout } = await run(["--json"]);
    expect(result).toBe(0);
    const rows = requireArrayField(parseJsonRecord(stdout), "rows");
    expect(rows).toHaveLength(1);
    const row = requireRecord(rows[0]);
    expect(row["workload"]).toBe("orphan");
    expect(row["node"]).toBe(NODE);
    expect(row["decodeTokPerSec"]).toBe(45.1);
  });

  test("E8: peer-only snapshots order their node lists", async () => {
    const peerB: PeerNode = { id: "peer-b", endpoint: "https://peer-b.invalid" };
    const peerA: PeerNode = { id: "peer-a", endpoint: "https://peer-a.invalid" };
    const { run } = harness({
      peers: [peerB, peerA],
      peerSnapshot: (peer: PeerNode): Promise<FleetSnapshotEntry | null> =>
        Promise.resolve(
          fleetSnapshot(SNAP_TS, undefined, peer.id, [{ name: "shared", kind: "ModelHost" }]),
        ),
    });

    const { result, stdout } = await run(["--json"]);
    expect(result).toBe(0);
    const record = parseJsonRecord(stdout);
    expect(record["snapshots"]).toBe(2);
    const rows = requireArrayField(record, "rows");
    expect(rows).toHaveLength(1);
    const row = requireRecord(rows[0]);
    expect(row["workload"]).toBe("shared");
    expect(row["node"]).toBe("peer-a");
    expect(row["sampledAt"]).toBeNull();
    for (const key of [
      "decodeTokPerSec",
      "prefillTokPerSec",
      "meanBusySlots",
      "deferredShare",
      "counterResets",
    ]) {
      expect(row[key]).toBeNull();
    }
  });

  test("E9: rows are sorted by workload name", async () => {
    const snapshot = fleetSnapshot(SNAP_TS, undefined, NODE, [
      { name: "zeta", kind: "ModelHost" },
      { name: "alpha", kind: "ModelHost" },
    ]);
    const { run } = harness({ local: () => Promise.resolve(snapshot) });

    const { result, stdout } = await run(["--json"]);
    expect(result).toBe(0);
    const rows = requireArrayField(parseJsonRecord(stdout), "rows");
    expect(rows.map(requireRecord).map((row) => row["workload"])).toEqual(["alpha", "zeta"]);
  });

  test("E10: watch frame with no snapshot", async () => {
    const empty = harness({ abortOnSleep: true });
    const { result, stdout, stderr } = await empty.run(["--watch=1"]);
    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(
      `llamactl workload top  ${NOW_ISO}  (0 node snapshot(s))\n${NO_SNAPSHOT_REASON}\n`,
    );

    const tty = harness({ abortOnSleep: true, isTTY: true });
    const clear = await tty.run(["--watch=1"]);
    expect(clear.result).toBe(0);
    expect(clear.stdout.startsWith("\x1b[H\x1b[2Jllamactl workload top")).toBe(true);
  });

  test("E11: cell formatting", async () => {
    const stats: WorkloadThroughputStats = {
      ...FULL_STATS,
      counterResets: 0,
      decodeTokPerSec: { median: 45.1, p10: 42, p90: 48, count: 11 },
      prefillTokPerSec: { median: 589, p10: 174, p90: 600, count: 11 },
      meanBusySlots: 0.5,
      deferredShare: 0.1234,
    };
    const snapshot = fleetSnapshot(SNAP_TS, [throughputEntry(stats)]);
    const { run } = harness({ local: () => Promise.resolve(snapshot) });

    const { result, stdout } = await run([]);
    expect(result).toBe(0);
    const row = stdout.split("\n").find((line) => line.startsWith(`${WORKLOAD} `));
    expect(row?.trim().split(/\s+/)).toEqual([
      "w1",
      "local",
      "45.1",
      "589.0",
      "0.50",
      "12.3%",
      "0",
      SAMPLED_AT,
    ]);
  });
});
