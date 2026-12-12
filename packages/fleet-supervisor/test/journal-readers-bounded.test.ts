import { afterEach, describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MAX_JOURNAL_LINE_BYTES } from "../src/journal-reader.js";
import { readCurrentLeaseHolder, readRecentMovesFromJournal } from "../src/journal.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const dirs: string[] = [];

function journal(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "fleet-journal-bounded-"));
  dirs.push(dir);
  const path = join(dir, "journal.jsonl");
  writeFileSync(path, contents, "utf8");
  return path;
}

function leaseElection(ts: string, holder: string): string {
  return JSON.stringify({ kind: "fleet-lease-election", ts, holder });
}

function oversizedLeaseElection(ts: string, holder: string): string {
  const line = JSON.stringify({
    kind: "fleet-lease-election",
    ts,
    holder,
    pad: "x".repeat(MAX_JOURNAL_LINE_BYTES),
  });
  expect(Buffer.byteLength(line, "utf8")).toBeGreaterThan(MAX_JOURNAL_LINE_BYTES);
  return line;
}

function oversizedMove(ts: string, workload: string): string {
  const line = JSON.stringify({
    kind: "fleet-move",
    workload,
    ts,
    pad: "x".repeat(MAX_JOURNAL_LINE_BYTES),
  });
  expect(Buffer.byteLength(line, "utf8")).toBeGreaterThan(MAX_JOURNAL_LINE_BYTES);
  return line;
}

function fillerJsonLineOfBytes(targetBytes: number): string {
  const empty = JSON.stringify({ kind: "fleet-journal-filler", pad: "" });
  const padLength = targetBytes - Buffer.byteLength(empty, "utf8");
  expect(padLength).toBeGreaterThanOrEqual(0);
  const line = JSON.stringify({ kind: "fleet-journal-filler", pad: "x".repeat(padLength) });
  expect(Buffer.byteLength(line, "utf8")).toBe(targetBytes);
  return line;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("bounded journal readers (RED for #367)", () => {
  it("skips an over-cap election line and still reads the lines after it", () => {
    const path = journal(
      [
        leaseElection("2026-01-01T00:00:00Z", "node-early"),
        oversizedLeaseElection("2026-03-01T00:00:00Z", "node-oversized"),
        leaseElection("2026-02-01T00:00:00Z", "node-after"),
      ].join("\n") + "\n",
    );

    expect(readCurrentLeaseHolder(path)).toBe("node-after");
  });

  it("ignores an over-cap move line", () => {
    const path = journal(
      [
        JSON.stringify({ kind: "fleet-move", workload: "w-small", ts: "2026-01-01T00:00:00Z" }),
        oversizedMove("2026-01-02T00:00:00Z", "w-big"),
        JSON.stringify({
          kind: "fleet-proposal",
          action: { type: "move" },
          transition: { subject: "w-after" },
          ts: "2026-01-03T00:00:00Z",
        }),
      ].join("\n") + "\n",
    );

    const moves = readRecentMovesFromJournal(path).sort((a, b) =>
      a.workload.localeCompare(b.workload),
    );
    expect(moves).toEqual([
      { workload: "w-after", movedAtMs: Date.parse("2026-01-03T00:00:00Z") },
      { workload: "w-small", movedAtMs: Date.parse("2026-01-01T00:00:00Z") },
    ]);
  });

  it("skips an over-cap final election line without a trailing newline", () => {
    const path = journal(
      [
        leaseElection("2026-01-01T00:00:00Z", "node-early"),
        oversizedLeaseElection("2026-03-01T00:00:00Z", "node-oversized"),
      ].join("\n"),
    );

    expect(readCurrentLeaseHolder(path)).toBe("node-early");
  });
});

describe("bounded journal reader regression guards", () => {
  it("preserves a multi-byte holder whose two-byte character straddles byte offset 65536", () => {
    const holder = "nodé-ü";
    const leaseLine = leaseElection("2026-01-01T00:00:00Z", holder);
    const holderOffset = leaseLine.indexOf("é");
    expect(holderOffset).toBeGreaterThanOrEqual(0);
    const bytesBeforeMultiByte = Buffer.byteLength(leaseLine.slice(0, holderOffset), "utf8");
    const leaseLineStartByte = 65535 - bytesBeforeMultiByte;
    const filler = fillerJsonLineOfBytes(leaseLineStartByte - 1);
    const contents = filler + "\n" + leaseLine + "\n";

    expect(Buffer.byteLength(filler, "utf8") + 1).toBe(leaseLineStartByte);
    expect(leaseLineStartByte + bytesBeforeMultiByte).toBe(65535);
    expect(readCurrentLeaseHolder(journal(contents))).toBe(holder);
  });

  it("counts a final valid line without a trailing newline in both readers", () => {
    const ts = "2026-01-01T00:00:00Z";
    const leasePath = journal(leaseElection(ts, "node-final"));
    const movePath = journal(JSON.stringify({ kind: "fleet-move", workload: "w-final", ts }));

    expect(readCurrentLeaseHolder(leasePath)).toBe("node-final");
    expect(readRecentMovesFromJournal(movePath)).toEqual([
      { workload: "w-final", movedAtMs: Date.parse(ts) },
    ]);
  });
});
