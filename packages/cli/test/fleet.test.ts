import {
  type AggregatedSnapshot,
  getLatestPerNode,
  openAggregatorDb,
  writeSnapshot,
} from "@llamactl/fleet-supervisor";
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FleetSnapshotEntry } from "../../fleet-supervisor/src/types.js";

import {
  aggregatorStartLine,
  persistSnapshots,
  type PersistSnapshotsOptions,
  runFleet,
  staleTransition,
} from "../src/commands/fleet.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const snap = (
  node: string,
  free: number,
  comp: number,
  ts = "2026-05-25T17:00:00Z",
): FleetSnapshotEntry => ({
  kind: "fleet-snapshot",
  ts,
  node,
  node_mem: {
    free_mb: free,
    active_mb: 0,
    inactive_mb: 0,
    wired_mb: 0,
    compressor_mb: comp,
    swap_in: 0,
    swap_out: 0,
  },
  workloads: [
    {
      name: "w1",
      kind: "ModelHost",
      endpoint: "http://127.0.0.1:8000",
      priority: 50,
      rss_mb: null,
      request_rate_5m: null,
      error_rate_5m: 0,
      p50_ms: 10,
      p95_ms: 20,
      models: [],
      reachable: true,
      consecutiveErrors: 0,
    },
  ],
});

function captureStdout<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  let out = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string | Uint8Array): true => {
    out += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  return fn()
    .then((result) => ({ result, out }))
    .finally(() => {
      process.stdout.write = orig;
    });
}

function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  let out = "";
  const orig = console.error;
  console.error = ((...args: unknown[]) => {
    out += `${args.map((x) => String(x)).join(" ")}\n`;
  }) as typeof console.error;
  return fn()
    .then((result) => ({ result, out }))
    .finally(() => {
      console.error = orig;
    });
}

describe("fleet command", () => {
  test("fleet snapshot prints local node latest snapshot JSON", async () => {
    const entry = snap("local", 2048, 100);
    const { result, out } = await captureStdout(() =>
      runFleet(["snapshot"], {
        // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
        readLocalSnapshot: async () => entry,
        readPeers: () => [],
        // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
        fetchPeerSnapshot: async () => null,
      }),
    );

    expect(result).toBe(0);
    const parsed = JSON.parse(out.trim()) as { kind: string; node: string };
    expect(parsed.kind).toBe("fleet-snapshot");
    expect(parsed.node).toBe("local");
    // One compact JSON line, not pretty-printed.
    expect(out).toBe(`${JSON.stringify(entry)}\n`);
  });

  test("fleet snapshot --all prints table with expected columns", async () => {
    const peers = [{ id: "mac-mini", endpoint: "https://mac-mini" }];
    const { result, out } = await captureStdout(() =>
      runFleet(["snapshot", "--all"], {
        // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
        readLocalSnapshot: async () => snap("local", 2048, 100),
        readPeers: () => peers,
        // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
        fetchPeerSnapshot: async () => snap("mac-mini", 3000, 90),
      }),
    );

    expect(result).toBe(0);
    expect(out).toContain("node | free_mb | compressor_mb | workloads | pressure");
    expect(out).toContain("local | 2048 | 100 | 1 | NORMAL");
    expect(out).toContain("mac-mini | 3000 | 90 | 1 | NORMAL");
  });

  test("fleet status prints one summary line per node", async () => {
    const peers = [{ id: "mac-mini", endpoint: "https://mac-mini" }];
    // The local row is named after the snapshot's own node field, and the workload
    // count includes workloads that are not reachable.
    const local = snap("mac-studio", 200, 3000);
    const firstWorkload = local.workloads[0];
    if (!firstWorkload) throw new Error("fixture has no workload");
    local.workloads.push({ ...firstWorkload, name: "w2", reachable: false });
    const { result, out } = await captureStdout(() =>
      runFleet(["status"], {
        // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
        readLocalSnapshot: async () => local,
        readPeers: () => peers,
        // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
        fetchPeerSnapshot: async () => snap("mac-mini", 3000, 90),
      }),
    );

    expect(result).toBe(0);
    expect(out).toBe(
      "mac-mini: free_mb=3000 compressor_mb=90 workloads=1 pressure=NORMAL\n" +
        "mac-studio: free_mb=200 compressor_mb=3000 workloads=2 pressure=HIGH\n",
    );
  });

  test("fleet status and snapshot ignore extra arguments, including --help", async () => {
    const entry = snap("local", 2048, 100);
    const deps = {
      // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
      readLocalSnapshot: async (): Promise<FleetSnapshotEntry | null> => entry,
      readPeers: (): { id: string; endpoint: string }[] => [
        { id: "mac-mini", endpoint: "https://mac-mini" },
      ],
      // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
      fetchPeerSnapshot: async (): Promise<FleetSnapshotEntry | null> => snap("mac-mini", 3000, 90),
    };
    const statusLines =
      "local: free_mb=2048 compressor_mb=100 workloads=1 pressure=NORMAL\n" +
      "mac-mini: free_mb=3000 compressor_mb=90 workloads=1 pressure=NORMAL\n";

    const plain = await captureStdout(() => runFleet(["status"], deps));
    expect(plain.result).toBe(0);
    expect(plain.out).toBe(statusLines);

    const extra = await captureStdout(() => runFleet(["status", "--json", "extra"], deps));
    expect(extra.result).toBe(0);
    expect(extra.out).toBe(statusLines);

    const statusHelp = await captureStdout(() => runFleet(["status", "--help"], deps));
    expect(statusHelp.result).toBe(0);
    expect(statusHelp.out).toBe(statusLines);

    const snapshotHelp = await captureStdout(() => runFleet(["snapshot", "--help"], deps));
    expect(snapshotHelp.result).toBe(0);
    expect(snapshotHelp.out).toBe(`${JSON.stringify(entry)}\n`);

    const snapshotExtra = await captureStdout(() => runFleet(["snapshot", "extra", "--all"], deps));
    expect(snapshotExtra.result).toBe(0);
    expect(snapshotExtra.out).toBe(
      "node | free_mb | compressor_mb | workloads | pressure\n" +
        "local | 2048 | 100 | 1 | NORMAL\n" +
        "mac-mini | 3000 | 90 | 1 | NORMAL\n",
    );
  });

  test("an unknown subcommand prints the refusal and usage to stderr and exits 1", async () => {
    const { result, out: stderr } = await captureStderr(() =>
      captureStdout(() => runFleet(["help"], {})),
    );
    expect(result.result).toBe(1);
    expect(stderr).toContain("Unknown fleet subcommand: help");
    expect(stderr).toContain("Usage: llamactl fleet <subcommand>");
    expect(result.out).toBe("");
  });

  test("fleet snapshot exits non-zero when local snapshot is missing", async () => {
    const { result, out } = await captureStderr(() =>
      runFleet(["snapshot"], {
        // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
        readLocalSnapshot: async () => null,
        readPeers: () => [],
        // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
        fetchPeerSnapshot: async () => null,
      }),
    );
    expect(result).toBe(1);
    expect(out).toContain("no local fleet-snapshot entry found");
  });

  test("fleet status and snapshot --all exit 0 with no rows", async () => {
    const deps = {
      // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
      readLocalSnapshot: async (): Promise<FleetSnapshotEntry | null> => null,
      readPeers: (): { id: string; endpoint: string }[] => [],
      // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
      fetchPeerSnapshot: async (): Promise<FleetSnapshotEntry | null> => null,
    };

    const status = await captureStdout(() => runFleet(["status"], deps));
    expect(status.result).toBe(0);
    expect(status.out).toBe("");

    const table = await captureStdout(() => runFleet(["snapshot", "--all"], deps));
    expect(table.result).toBe(0);
    expect(table.out).toBe("node | free_mb | compressor_mb | workloads | pressure\n");
  });

  test("fleet status rejects with nothing on stdout when one peer fetch fails", async () => {
    const peers = [
      { id: "mac-mini", endpoint: "https://mac-mini" },
      { id: "m4-pro", endpoint: "https://m4-pro" },
    ];
    let out = "";
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array): true => {
      out += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    };
    let rejected: unknown = null;
    try {
      await runFleet(["status"], {
        // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
        readLocalSnapshot: async () => snap("local", 2048, 100),
        readPeers: () => peers,
        fetchPeerSnapshot: async (peer) => {
          if (peer.id === "m4-pro") throw new Error("peer m4-pro returned 503");
          return await Promise.resolve(snap(peer.id, 3000, 90));
        },
      });
    } catch (err) {
      rejected = err;
    } finally {
      process.stdout.write = orig;
    }

    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toBe("peer m4-pro returned 503");
    expect(out).toBe("");
  });
});

const NOW = (): Date => new Date("2026-10-26T10:00:00.000Z");

const aggregated = (nodeId: string): AggregatedSnapshot => ({
  nodeId,
  fetchedAt: 0,
  snapshot: snap(nodeId, 2048, 100),
  stale: false,
});

describe("persistSnapshots", () => {
  test("keeps writing after a row fails and logs one timestamped line for it", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-persist-test-"));
    const db = openAggregatorDb(join(dir, "cluster.db"));
    try {
      const calls: string[] = [];
      const lines: string[] = [];
      const log = (line: string): void => {
        lines.push(line);
      };
      const write: NonNullable<PersistSnapshotsOptions["write"]> = (d, node, snapshot) => {
        calls.push(node);
        if (node === "node-2") throw new Error("database is locked");
        writeSnapshot(d, node, snapshot);
      };
      const rows: AggregatedSnapshot[] = [
        aggregated("node-1"),
        aggregated("node-2"),
        aggregated("node-3"),
        { nodeId: "node-4", fetchedAt: null, snapshot: null, stale: true },
      ];
      let failed = -1;
      expect(() => {
        failed = persistSnapshots(db, rows, { write, log, now: NOW });
      }).not.toThrow();
      expect(failed).toBe(1);
      expect(calls).toEqual(["node-1", "node-2", "node-3"]);
      expect(getLatestPerNode(db).map((row) => row.node)).toEqual(["node-1", "node-3"]);
      expect(lines).toEqual([
        "2026-10-26T10:00:00.000Z fleet aggregator: snapshot write failed for node node-2: database is locked\n",
      ]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a later cycle with the default writer persists every row after a failing cycle", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-persist-test-"));
    const db = openAggregatorDb(join(dir, "cluster.db"));
    try {
      const lines: string[] = [];
      const log = (line: string): void => {
        lines.push(line);
      };
      const rows = [aggregated("node-1"), aggregated("node-2"), aggregated("node-3")];
      let firstFailed = -1;
      expect(() => {
        firstFailed = persistSnapshots(db, rows, {
          write: () => {
            throw new Error("database is locked");
          },
          log,
          now: NOW,
        });
      }).not.toThrow();
      expect(firstFailed).toBe(3);
      expect(lines).toHaveLength(3);
      expect(getLatestPerNode(db)).toHaveLength(0);

      expect(persistSnapshots(db, rows, { log, now: NOW })).toBe(0);
      expect(lines).toHaveLength(3);
      expect(getLatestPerNode(db).map((row) => row.node)).toEqual(["node-1", "node-2", "node-3"]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const staleRow = (nodeId: string, error?: string): AggregatedSnapshot => ({
  nodeId,
  fetchedAt: null,
  snapshot: null,
  stale: true,
  ...(error !== undefined ? { error } : {}),
});

describe("staleTransition", () => {
  test("reports the stale set once with each error, then stays quiet while it is unchanged", () => {
    const rows = [aggregated("node-1"), staleRow("node-2", "ECONNREFUSED")];
    const first = staleTransition(null, rows, NOW());
    expect(first.line).toBe(
      "2026-10-26T10:00:00.000Z fleet aggregator: stale peers: node-2 (ECONNREFUSED)\n",
    );
    const second = staleTransition(first.key, rows, NOW());
    expect(second.line).toBeNull();
    expect(second.key).toBe(first.key);
  });

  test("reports recovery once as all peers fresh", () => {
    const stale = staleTransition(
      null,
      [aggregated("node-1"), staleRow("node-2", "ECONNREFUSED")],
      NOW(),
    );
    const fresh = [aggregated("node-1"), aggregated("node-2")];
    const recovered = staleTransition(stale.key, fresh, NOW());
    expect(recovered.line).toBe("2026-10-26T10:00:00.000Z fleet aggregator: all 2 peers fresh\n");
    expect(staleTransition(recovered.key, fresh, NOW()).line).toBeNull();
  });

  test("the first cycle writes one line even when every peer is fresh", () => {
    expect(staleTransition(null, [aggregated("node-1"), aggregated("node-2")], NOW()).line).toBe(
      "2026-10-26T10:00:00.000Z fleet aggregator: all 2 peers fresh\n",
    );
  });

  test("a changed error on the same stale node is a new line", () => {
    const first = staleTransition(null, [staleRow("node-2", "ECONNREFUSED")], NOW());
    const changed = staleTransition(
      first.key,
      [staleRow("node-2", "peer node-2 returned 503")],
      NOW(),
    );
    expect(changed.line).toBe(
      "2026-10-26T10:00:00.000Z fleet aggregator: stale peers: node-2 (peer node-2 returned 503)\n",
    );
  });

  test("sorts stale peers by node id and labels a row without an error as stale", () => {
    const rows = [staleRow("node-b"), staleRow("node-a", "fetch failed"), aggregated("node-c")];
    expect(staleTransition(null, rows, NOW()).line).toBe(
      "2026-10-26T10:00:00.000Z fleet aggregator: stale peers: node-a (fetch failed), node-b (stale)\n",
    );
  });

  test("the same stale set in a different row order writes nothing", () => {
    const first = staleTransition(null, [staleRow("node-a", "x"), staleRow("node-b", "y")], NOW());
    const reordered = staleTransition(
      first.key,
      [staleRow("node-b", "y"), staleRow("node-a", "x")],
      NOW(),
    );
    expect(reordered.line).toBeNull();
  });
});

describe("aggregatorStartLine", () => {
  test("ends the start line with the running commit", () => {
    expect(aggregatorStartLine(NOW(), "abc1234", "/tmp/c.db", 2)).toBe(
      "2026-10-26T10:00:00.000Z fleet aggregator: serving db=/tmp/c.db peers=2 commit=abc1234\n",
    );
  });

  test("prints commit=unknown when the commit cannot be read", () => {
    expect(aggregatorStartLine(NOW(), null, "/tmp/c.db", 2)).toBe(
      "2026-10-26T10:00:00.000Z fleet aggregator: serving db=/tmp/c.db peers=2 commit=unknown\n",
    );
  });
});

describe("fleet aggregator serve", () => {
  test("--once writes a timestamped start line with the commit and the peer summary to stderr", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-serve-test-"));
    const dbPath = join(dir, "cluster.db");
    let out = "";
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): true => {
      out += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    };
    let result = -1;
    try {
      result = await runFleet(["aggregator", "serve", "--once", "--db", dbPath], {
        readPeers: () => [],
        readCommit: () => "abc1234",
      });
    } finally {
      process.stderr.write = orig;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(result).toBe(0);
    const lines = out.split("\n").filter((line) => line.includes("fleet aggregator:"));
    expect(lines.map((line) => line.slice(line.indexOf(" ") + 1))).toEqual([
      `fleet aggregator: serving db=${dbPath} peers=0 commit=abc1234`,
      "fleet aggregator: all 0 peers fresh",
    ]);
    for (const line of lines) {
      const stamp = line.slice(0, line.indexOf(" "));
      expect(new Date(stamp).toISOString()).toBe(stamp);
    }
  });

  test("--once starts and prints commit=unknown when the commit cannot be read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-serve-test-"));
    const dbPath = join(dir, "cluster.db");
    let out = "";
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): true => {
      out += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    };
    let result = -1;
    try {
      result = await runFleet(["aggregator", "serve", "--once", "--db", dbPath], {
        readPeers: () => [],
        readCommit: () => null,
      });
    } finally {
      process.stderr.write = orig;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(result).toBe(0);
    const lines = out.split("\n").filter((line) => line.includes("fleet aggregator:"));
    expect(lines.map((line) => line.slice(line.indexOf(" ") + 1))).toEqual([
      `fleet aggregator: serving db=${dbPath} peers=0 commit=unknown`,
      "fleet aggregator: all 0 peers fresh",
    ]);
  });
});
