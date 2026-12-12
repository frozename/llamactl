import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521: perf host reader failure reasons slice
// Source pins run before doc pins so a source mutant surfaces its own
// needle; the doc subsection does not exist at base, so the doc
// assertions fail.
describe("#521 perf host reader failure reasons", () => {
  const runnerSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/runner.ts"));
  const readersSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/readers.ts"));

  const readPeakGttBody = enclosingBody(runnerSrc, "async function readPeakGtt(");
  const gttReasonBody = enclosingBody(runnerSrc, "function gttObservationReason(");
  const ioReasonBody = enclosingBody(runnerSrc, "function ioReaderReason(");
  const peakRssReasonBody = enclosingBody(runnerSrc, "function peakRssReason(");
  const runIoPhaseBody = enclosingBody(runnerSrc, "async function runIoPhase(");
  const runMemoryPhaseBody = enclosingBody(runnerSrc, "async function runMemoryPhase(");
  const readerErrorBody = enclosingBody(runnerSrc, "function readerErrorMessage(");
  const hostReadersBody = enclosingBody(readersSrc, "export function createPerfHostReaders(");

  const sec = flat(sectionBody(/^### Host reader failures for an arm/) ?? "");

  test("source pins: the runner names each reader failure reason", () => {
    expect(readPeakGttBody).toContain("GTT reader failed: ");
    expect(gttReasonBody).toContain("(status: ");
    expect(gttReasonBody).toContain(", source: ");
    expect(gttReasonBody).toContain("usedBytes: ");
    expect(ioReasonBody).toContain("I/O reader failed: ");
    expect(ioReasonBody).toContain("I/O reader returned an invalid sample (");
    expect(ioReasonBody).toContain("I/O reader returned no sample");
    expect(peakRssReasonBody).toContain("peak-RSS reader failed: ");
    expect(peakRssReasonBody).toContain("a peak RSS must be a positive safe integer byte count");
    expect(peakRssReasonBody).toContain("peak-RSS reader returned no sample");
    expect(runIoPhaseBody).toContain("ioReaderReason(");
    expect(runMemoryPhaseBody).toContain("peakRssReason(");
    expect(readerErrorBody).toContain("instanceof Error");
  });

  test("linux host readers let a failed /proc read reject; darwin rejects a failed proc_pid_rusage call", () => {
    const linuxPart = hostReadersBody.slice(hostReadersBody.indexOf('if (platform !== "linux")'));
    expect(linuxPart).not.toContain("catch");

    const darwinPart = hostReadersBody.slice(
      hostReadersBody.indexOf('if (platform === "darwin")'),
      hostReadersBody.indexOf('if (platform !== "linux")'),
    );
    expect(darwinPart).toContain("RUSAGE_INFO_V2) returned ");
    expect(darwinPart).toContain("RUSAGE_INFO_V4) returned ");
    expect(darwinPart).not.toContain("catch {");
    expect(darwinPart).not.toContain("if (rc !== 0) return null");
  });

  test("doc subsection sits after the load and prefill metrics subsection", () => {
    expect(sec.length).toBeGreaterThan(0);
    const lines = doc.split("\n");
    const hostIdx = lines.findIndex((line) =>
      line.startsWith("### Host reader failures for an arm"),
    );
    const loadIdx = lines.indexOf("### Load and prefill metrics for an arm");
    expect(hostIdx).toBeGreaterThan(loadIdx);
    expect(lines.slice(loadIdx + 1, hostIdx).some((line) => line.startsWith("## "))).toBe(false);
  });

  test("doc pins the reader failure reason templates", () => {
    for (const needle of [
      "`I/O reader failed: <message>`",
      "`I/O reader returned no sample`",
      "`I/O reader returned an invalid sample (read_bytes <read>, write_bytes <write>); I/O byte counts must be non-negative safe integers`",
      "`peak-RSS reader failed: <message>`",
      "`peak-RSS reader returned no sample`",
      "`peak-RSS reader returned <value>; a peak RSS must be a positive safe integer byte count`",
      "`GTT reader failed: <message>`",
      "`GTT reader returned no sample`",
      "`GTT reader returned no sample (status: <status>)`",
      "`GTT reader returned no sample (status: <status>, source: <source>)`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("doc pins the probe, runner and reader names", () => {
    for (const needle of ["probeGpuGtt", "runPerfSuite", "createPerfHostReaders"]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("doc pins the probe statuses", () => {
    for (const needle of ["denied", "unavailable", "unsupported"]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("doc pins the failure-semantics phrases", () => {
    for (const needle of [
      "never recorded as 0",
      "lets a failed /proc read reject with the read error",
      "/proc text it cannot parse still resolves null",
      "`I/O reader failed: EACCES: permission denied, open '/proc/<pid>/io'`",
      "reports an empty source",
      "status-only form",
      "An invalid sample wins over a null sample whatever its position, so a null start sample with an invalid end sample records the invalid-sample reason.",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("doc pins the darwin proc_pid_rusage failure contract", () => {
    for (const needle of [
      "a non-zero `proc_pid_rusage` return",
      "`I/O reader failed: proc_pid_rusage(<pid>, RUSAGE_INFO_V2) returned <rc>`",
      "`peak-RSS reader failed: proc_pid_rusage(<pid>, RUSAGE_INFO_V4) returned <rc>`",
      "a throwing `proc_pid_rusage` call rejects with its own error",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("doc pins zero VmHWM as an invalid sample and drops the old null wording", () => {
    expect(sec).toContain("`VmHWM: 0 kB`");
    expect(sec).not.toContain("returning null or a non-positive number records");
    expect(sec).not.toContain("returns null or an invalid sample at");
  });

  test("doc no longer pins darwin rusage failures as null", () => {
    expect(sec).not.toContain("into null the same way");
  });
});
