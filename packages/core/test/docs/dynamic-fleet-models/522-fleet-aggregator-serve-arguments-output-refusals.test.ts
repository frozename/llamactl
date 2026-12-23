// Part of #522: fleet aggregator serve arguments, output and refusals
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const CITED_PATHS = [
  "packages/cli/src/commands/fleet.ts",
  "packages/cli/src/bin.ts",
  "packages/fleet-supervisor/src/aggregator.ts",
  "packages/fleet-supervisor/src/aggregator-db.ts",
  "packages/fleet-supervisor/src/peer-fetch.ts",
  "packages/core/src/config/peers.ts",
  "packages/cli/src/commands/supervisor.ts",
  "packages/remote/src/workload/apply.ts",
  "packages/remote/src/infra/services.ts",
  "packages/cli/test/fleet.test.ts",
  "packages/fleet-supervisor/test/aggregator.test.ts",
  "packages/fleet-supervisor/test/aggregatorDb.test.ts",
  "packages/fleet-supervisor/test/peer-fetch-timeout.test.ts",
];

const HEADING = /^### Arguments, output and refusals of fleet aggregator serve/;

const RAW = sectionBody(HEADING);
const S = flat(RAW ?? "");

const D1_SENTENCES = [
  "Part of #522.",
  "`llamactl fleet aggregator serve [--once] [--db <path>]`",
  "`runFleetAggregatorServe`",
  "`Unknown fleet subcommand: aggregator`",
  "exits 1",
  "does not list it",
  "There is no help form",
  "`fleet aggregator serve --help` starts serving",
];

const D2_SENTENCES = [
  "`--once` is matched as an exact token",
  "the first `--db` wins",
  "`--db=<path>` is silently ignored",
  "a `--db` in last position",
  "`~/.llamactl/fleet/cluster.db`",
  "`defaultAggregatorDbPath`",
  "does not read `DEV_STORAGE`",
  "15 s `busy_timeout`",
  "newest 200 rows per node",
  "`SNAPSHOT_RETENTION_PER_NODE`",
  "always open the default path",
];

const D3_SENTENCES = [
  "`listPeers`",
  "`https:` endpoint",
  "The command calls `listPeers` with no current node name, so it drops only the node named `local` and any node whose endpoint is `inproc://local`.",
  "An agent node with any other name and an `https:` endpoint is polled and gets rows in the database, including the machine running the aggregator when its own node is configured that way.",
  "`peers=0`",
];

const D4_SENTENCES = [
  "nothing is written to stdout",
  "there is no JSON form",
  "`<ts> fleet aggregator: serving db=<path> peers=<n> commit=<commit>`",
  "`unknown`",
  "printed before the database is opened",
  "`<ts> fleet aggregator: all <n> peers fresh`",
  "`<ts> fleet aggregator: stale peers: <node> (<reason>), ...`",
  "sorted by node id",
  "The first cycle always prints one of the two",
  "`peer <node> returned <status>`",
  "`peer <node> snapshot timed out after 8000ms`",
  "`empty snapshot`",
  "gives `stale`",
  "`<ts> fleet aggregator: snapshot write failed for node <node>: <message>`",
];

const D5_SENTENCES = [
  "With `--once`",
  "exits 0 even when every peer is stale",
  "every 30 s",
  "about 30 s after start",
  "90 s",
  "keeps its `received_at`",
  "SIGINT or SIGTERM",
  "without a final write",
  "non-zero exit",
  "`com.llamactl.fleet-aggregator`",
  "`CONTROL_PLANE_LABELS`",
  "`llamactl infra restart-control-plane`",
];

describe("#522 fleet aggregator serve arguments, output and refusals", () => {
  test("A0: the arguments/output/refusals section exists", () => {
    expect(RAW, "missing section").toBeDefined();
  });

  test("A1: the section sits between swap observations and supervisor status", () => {
    const lines = doc.split("\n");
    const swapIndex = lines.findIndex((line) =>
      line.startsWith("### Supervisor swap observations"),
    );
    const headingIndex = lines.findIndex((line) =>
      line.startsWith("### Arguments, output and refusals of fleet aggregator serve"),
    );
    const supervisorIndex = lines.findIndex((line) =>
      line.startsWith("### Arguments, output and refusals of supervisor status"),
    );

    expect(swapIndex, "swap observations heading").toBeGreaterThanOrEqual(0);
    expect(headingIndex, "section heading").toBeGreaterThanOrEqual(0);
    expect(supervisorIndex, "supervisor status heading").toBeGreaterThanOrEqual(0);
    expect(swapIndex, "swap observations heading before section").toBeLessThan(headingIndex);
    expect(headingIndex, "section before supervisor status heading").toBeLessThan(supervisorIndex);
  });

  test("A2: fleet command and aggregator sources keep their behavior", () => {
    const fleetSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/fleet.ts"));
    for (const needle of [
      "  aggregator serve [--once] [--db <path>]",
      'if (sub === "aggregator" && rest[0] === "serve") {',
      'const once = rest.includes("--once");',
      'const dbPath = parseFlagValue(rest, "--db") ?? defaultAggregatorDbPath();',
      "const i = args.findIndex((x) => x === name);",
      "return args[i + 1];",
      'fleet aggregator: serving db=${dbPath} peers=${String(peerCount)} commit=${commit ?? "unknown"}',
      "fleet aggregator: snapshot write failed for node ${row.nodeId}: ${message}",
      "if (row.snapshot === null) continue;",
      "`all ${String(rows.length)} peers fresh`",
      "stale peers: ${stale.map(",
      '.map((row) => ({ nodeId: row.nodeId, reason: row.error ?? "stale" }))',
      ".sort((a, b) => a.nodeId.localeCompare(b.nodeId));",
      "if (key === prevKey) return { key, line: null };",
      "}, 30_000);",
      'process.on("SIGINT", stop);',
      'process.on("SIGTERM", stop);',
      "console.error(`Unknown fleet subcommand: ${sub}`);",
    ]) {
      expect(fleetSrc, needle).toContain(needle);
    }
    const aggregatorSrc = readOrEmpty(join(REPO, "packages/fleet-supervisor/src/aggregator.ts"));
    for (const needle of [
      "const DEFAULT_POLL_MS = 30_000;",
      "const DEFAULT_STALE_AFTER_MS = 90_000;",
      'error: "empty snapshot",',
      'return { ...row, stale: true, error: row.error ?? "stale" };',
      "if (prior.fetchedAt !== null && now - prior.fetchedAt < this.pollIntervalMs) return;",
    ]) {
      expect(aggregatorSrc, needle).toContain(needle);
    }
    const aggregatorDbSrc = readOrEmpty(
      join(REPO, "packages/fleet-supervisor/src/aggregator-db.ts"),
    );
    for (const needle of [
      'return join(homedir(), ".llamactl", "fleet", "cluster.db");',
      "export const SNAPSHOT_RETENTION_PER_NODE = 200;",
      'db.run("PRAGMA busy_timeout = 15000");',
      "mkdirSync(dirname(path), { recursive: true });",
      "WHEN node_snapshots.snapshot_json = excluded.snapshot_json THEN node_snapshots.received_at",
    ]) {
      expect(aggregatorDbSrc, needle).toContain(needle);
    }
  });

  test("A3: peer fetch, peers filter and integration pins", () => {
    const peerFetchSrc = readOrEmpty(join(REPO, "packages/fleet-supervisor/src/peer-fetch.ts"));
    for (const needle of [
      "const DEFAULT_PEER_FETCH_TIMEOUT_MS = 8_000;",
      "`peer ${peer.id} returned ${String(result.statusCode)}`",
      "`peer ${peer.id} snapshot timed out after ${String(timeoutMs)}ms`",
      "if (result.statusCode === 204) return null;",
    ]) {
      expect(peerFetchSrc, needle).toContain(needle);
    }
    const peersSrc = readOrEmpty(join(REPO, "packages/core/src/config/peers.ts"));
    for (const needle of [
      ".filter((node) => isAgentNode(node))",
      ".filter((node) => isHttpsEndpoint(node.endpoint))",
      "node.endpoint !== LOCAL_NODE_ENDPOINT,",
      "node.name !== LOCAL_NODE_NAME &&",
      "const localNodeName = opts?.currentNodeName ?? LOCAL_NODE_NAME;",
    ]) {
      expect(peersSrc, needle).toContain(needle);
    }
    for (const needle of [
      "const readPeers = deps.readPeers ?? listPeers;",
      "return await runFleetAggregatorServe(rest, fullDeps.readPeers, fullDeps.readCommit);",
    ]) {
      expect(readOrEmpty(join(REPO, "packages/cli/src/commands/fleet.ts")), needle).toContain(
        needle,
      );
    }
    for (const needle of [
      'export const LOCAL_NODE_NAME = "local";',
      'export const LOCAL_NODE_ENDPOINT = "inproc://local";',
    ]) {
      expect(readOrEmpty(join(REPO, "packages/core/src/config/schema.ts")), needle).toContain(
        needle,
      );
    }
    const binSrc = readOrEmpty(join(REPO, "packages/cli/src/bin.ts"));
    expect(binSrc, "llamactl fleet snapshot [--all]").toContain("llamactl fleet snapshot [--all]");
    expect(binSrc, "return await runFleet(rest);").toContain("return await runFleet(rest);");
    expect(binSrc.toLowerCase()).not.toContain("aggregator");
    expect(
      readOrEmpty(join(REPO, "packages/cli/src/commands/supervisor.ts")),
      "const db = openAggregatorDb();",
    ).toContain("const db = openAggregatorDb();");
    expect(
      readOrEmpty(join(REPO, "packages/remote/src/workload/apply.ts")),
      "dbPath placement fallback",
    ).toContain("dbPath: opts.placement?.dbPath ?? defaultAggregatorDbPath(),");
    const servicesSrc = readOrEmpty(join(REPO, "packages/remote/src/infra/services.ts"));
    expect(servicesSrc, '"com.llamactl.fleet-aggregator",').toContain(
      '"com.llamactl.fleet-aggregator",',
    );
    expect(servicesSrc, "export const CONTROL_PLANE_LABELS").toContain(
      "export const CONTROL_PLANE_LABELS",
    );
  });

  test("P1: every cited path exists and is cited", () => {
    for (const path of CITED_PATHS) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
      expect(S, path).toContain("`" + path + "`");
    }
  });

  test("D1: arguments and refusals are documented", () => {
    for (const phrase of D1_SENTENCES) {
      expect(S, phrase.slice(0, 100)).toContain(phrase);
    }
  });

  test("D2: flag parsing and the database path are documented", () => {
    for (const phrase of D2_SENTENCES) {
      expect(S, phrase.slice(0, 100)).toContain(phrase);
    }
  });

  test("D3: the peer list is documented", () => {
    for (const phrase of D3_SENTENCES) {
      expect(S, phrase.slice(0, 100)).toContain(phrase);
    }
    expect(S, "no never-holds-a-row claim").not.toContain("never holds a row");
    expect(S, "no leaving-out-the-local-node claim").not.toContain("leaving out the local node");
  });

  test("D4: the text output is documented", () => {
    for (const phrase of D4_SENTENCES) {
      expect(S, phrase.slice(0, 100)).toContain(phrase);
    }
  });

  test("D5: lifecycle and supervision are documented", () => {
    for (const phrase of D5_SENTENCES) {
      expect(S, phrase.slice(0, 100)).toContain(phrase);
    }
    expect(S, "no always-exits-0 claim").not.toContain("always exits 0");
  });
});
