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

  test("F5: strict comparisons and exit codes are documented", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    expect(section, "lower bound wording").toContain("below 512");
    expect(section, "upper bound wording").toContain("above 2048");
    expect(section, "failure exit").toContain("exits 1");
    expect(section, "success exit").toContain("exits 0");
  });
});
