// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(
  sectionBody(/^### Arguments, output and refusals of fleet snapshot and fleet status$/) ?? "",
);

const fleetSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/fleet.ts"));
const journalSrc = readOrEmpty(join(REPO, "packages/fleet-supervisor/src/journal.ts"));
const snapshotReaderSrc = readOrEmpty(
  join(REPO, "packages/fleet-supervisor/src/snapshot-reader.ts"),
);
const peerFetchSrc = readOrEmpty(join(REPO, "packages/fleet-supervisor/src/peer-fetch.ts"));
const loopSrc = readOrEmpty(join(REPO, "packages/fleet-supervisor/src/loop.ts"));
const loopHelpersSrc = readOrEmpty(join(REPO, "packages/fleet-supervisor/src/loop-helpers.ts"));
const peersSrc = readOrEmpty(join(REPO, "packages/core/src/config/peers.ts"));
const schemaSrc = readOrEmpty(join(REPO, "packages/core/src/config/schema.ts"));
const tunnelRelaySrc = readOrEmpty(join(REPO, "packages/core/src/tunnel-relay.ts"));

describe("#522 fleet snapshot and fleet status arguments, output and refusals", () => {
  test("F1: section placement follows keep-alive and precedes qualification", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    const headingAt = doc.indexOf(
      "### Arguments, output and refusals of fleet snapshot and fleet status\n",
    );
    const keepAliveAt = doc.indexOf(
      "### Arguments, output and refusals of keep-alive start and stop",
    );
    const qualificationAt = doc.indexOf("\n## Qualification and promotion\n");

    expect(headingAt, "section heading").toBeGreaterThanOrEqual(0);
    expect(headingAt, "section after keep-alive").toBeGreaterThan(keepAliveAt);
    expect(headingAt, "section before qualification").toBeLessThan(qualificationAt);
  });

  test("F2: exact operator-facing fragments are documented", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    for (const fragment of [
      "Part of #522.",
      "`llamactl fleet snapshot [--all]`",
      "`llamactl fleet status`",
      "`Unknown fleet subcommand: <subcommand>`",
      "`fleet snapshot: no local fleet-snapshot entry found`",
      "`node | free_mb | compressor_mb | workloads | pressure`",
      "`<node> | <free_mb> | <compressor_mb> | <workloads> | <pressure>`",
      "`<node>: free_mb=<free_mb> compressor_mb=<compressor_mb> workloads=<workloads> pressure=<pressure>`",
      "`NORMAL`",
      "`HIGH`",
      "`/v1/fleet/snapshot`",
      "`peer <id> returned <status>`",
      "`peer <id> snapshot timed out after 8000ms`",
      "`tunnel-relay timed out after 8000ms`",
      "`fleetSnapshot`",
      "`$DEV_STORAGE/fleet-supervisor/journal.jsonl`",
      "`~/.llamactl/fleet-supervisor/journal.jsonl`",
      "`inproc://local`",
      "https",
      "512",
      "2048",
      "204",
    ]) {
      expect(section, fragment.slice(0, 80)).toContain(fragment);
    }

    expect(/\.ts:\d/.test(section), "no file:line citations").toBe(false);
    expect(section, "journal-tail is out of scope").not.toContain("--limit");
    expect(section, "db flags are out of scope").not.toContain("--db");
    expect(section, "aggregator serve is out of scope").not.toContain("--once");
  });

  test("F3: cited repository paths are exact and exist", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    const expected = [
      "packages/cli/src/commands/fleet.ts",
      "packages/fleet-supervisor/src/snapshot-reader.ts",
      "packages/fleet-supervisor/src/journal.ts",
      "packages/fleet-supervisor/src/peer-fetch.ts",
      "packages/fleet-supervisor/src/loop.ts",
      "packages/core/src/config/peers.ts",
      "packages/core/src/tunnel-relay.ts",
      "packages/cli/test/fleet.test.ts",
    ];
    const cited = [
      ...new Set(
        [...section.matchAll(/`((?:packages|docs)\/[^`\s]+\.(?:ts|md))`/g)].map(
          (match) => match[1],
        ),
      ),
    ].filter((path): path is string => path !== undefined);

    for (const path of expected) {
      expect(cited, path).toContain(path);
    }
    for (const path of cited) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });

  test("F4: source anchors keep the documented behavior wired", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    for (const needle of [
      "snapshot [--all]",
      "Unknown fleet subcommand: ",
      "fleet snapshot: no local fleet-snapshot entry found",
      "node | free_mb | compressor_mb | workloads | pressure",
      "< DEFAULT_PRESSURE_THRESHOLDS.headroomMinMb",
      "> DEFAULT_PRESSURE_THRESHOLDS.compressorWarnMb",
      "rows.sort((a, b) => a.node.localeCompare(b.node))",
      "readLatestFleetSnapshotFromJournal(defaultFleetJournalPath())",
      "const peers = deps.readPeers();",
      "deps.readPeers ?? listPeers",
    ]) {
      expect(fleetSrc, needle).toContain(needle);
    }

    expect(loopSrc, "headroom default").toContain("headroomMinMb: 512");
    expect(loopSrc, "compressor warn default").toContain("compressorWarnMb: 2048");
    expect(loopHelpersSrc, "inclusive supervisor bound").toContain(
      "free_mb <= pressureThresholds.headroomMinMb",
    );

    for (const needle of [
      "DEFAULT_PEER_FETCH_TIMEOUT_MS = 8_000",
      '"/v1/fleet/snapshot"',
      "result.statusCode === 204",
      "returned ${String(result.statusCode)}",
      "snapshot timed out after ${String(timeoutMs)}ms",
      'method: "fleetSnapshot"',
      "peer.tunnelPreferred === true",
    ]) {
      expect(peerFetchSrc, needle).toContain(needle);
    }

    expect(tunnelRelaySrc, "relay timeout").toContain(
      "tunnel-relay timed out after ${String(timeoutMs)}ms",
    );
    expect(journalSrc, "journal path").toContain("fleet-supervisor/journal.jsonl");
    expect(snapshotReaderSrc, "snapshot type tag").toContain('"fleet-snapshot"');

    for (const needle of [
      "export function listPeers",
      "isAgentNode(node)",
      "isHttpsEndpoint(node.endpoint)",
      "node.endpoint !== LOCAL_NODE_ENDPOINT",
      "opts?.currentNodeName ?? LOCAL_NODE_NAME",
    ]) {
      expect(peersSrc, needle).toContain(needle);
    }

    expect(schemaSrc, "local node name").toContain('LOCAL_NODE_NAME = "local"');
    expect(schemaSrc, "local node endpoint").toContain('LOCAL_NODE_ENDPOINT = "inproc://local"');
  });

  test("F5: strict pressure bounds and per-form exit codes are documented", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    for (const sentence of [
      "`HIGH` when free_mb is below 512 or compressor_mb is above 2048, and `NORMAL` otherwise.",
      "The comparisons are strict, so exactly 512 MB free or exactly 2048 MB of compressor reads `NORMAL` here; the supervisor loop's own pressure breach uses inclusive bounds.",
      "Bare `llamactl fleet` prints the usage on stdout and exits 1.",
      "`-h` or `--help` as the subcommand prints the usage on stdout and exits 0.",
      "prints `Unknown fleet subcommand: <subcommand>` and then the usage on stderr, and exits 1;",
      "The command prints that entry as one compact JSON line on stdout and exits 0.",
      "prints `fleet snapshot: no local fleet-snapshot entry found` on stderr and exits 1.",
      "A 204 reply leaves that peer out; any other non-200 status throws `peer <id> returned <status>`.",
      "Peers are fetched together, so one failing peer fails the whole command: no rows print and the CLI exits non-zero with that error.",
      "Both exit 0 even with no rows: `--all` then prints only the header and `status` prints nothing.",
    ]) {
      expect(section, sentence.slice(0, 80)).toContain(sentence);
    }

    for (const needle of [
      'if (s.node_mem.free_mb < DEFAULT_PRESSURE_THRESHOLDS.headroomMinMb) return "HIGH";',
      'if (s.node_mem.compressor_mb > DEFAULT_PRESSURE_THRESHOLDS.compressorWarnMb) return "HIGH";',
      "return sub ? 0 : 1;",
      "await Promise.all(",
      "const s = await deps.fetchPeerSnapshot(peer);",
      "if (s) rows.push(toRow(peer.id, s));",
      'const all = rest.includes("--all");',
    ]) {
      expect(fleetSrc, needle).toContain(needle);
    }
  });

  test("F6: journal path, entry selection and ignored global flags are documented", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    for (const sentence of [
      "the fallback applies only when DEV_STORAGE is unset, so an empty DEV_STORAGE reads `/fleet-supervisor/journal.jsonl`.",
      "the entry with the greatest `ts` wins with no filter on its `node` field;",
      "called with no arguments, so the global `--context` and `--cluster-config` flags are ignored",
    ]) {
      expect(section, sentence.slice(0, 80)).toContain(sentence);
    }

    expect(journalSrc, "DEV_STORAGE fallback is nullish").toContain(
      'process.env["DEV_STORAGE"] ?? `${homedir()}/.llamactl`',
    );
    expect(snapshotReaderSrc, "greatest ts wins").toContain(
      "if (latest === null || entry.ts > latest.ts) latest = entry;",
    );
    expect(snapshotReaderSrc, "no node filter").not.toContain(".node");
    expect(peersSrc, "listPeers loads the default config").toContain(
      "const config = loadConfig(undefined,",
    );
  });
});
