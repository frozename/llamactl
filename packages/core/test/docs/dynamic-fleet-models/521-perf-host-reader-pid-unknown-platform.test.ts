import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521: the unknown-engine-PID reason must be platform-aware.
// macOS peak memory comes from the proc_pid_rusage lifetime footprint, so
// naming Linux-only VmHWM there sends the operator down the wrong path.
describe("#521 perf host reader unknown-pid platform reasons", () => {
  const readersSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/readers.ts"));
  const hostReadersBody = enclosingBody(readersSrc, "export function createPerfHostReaders(");
  const sec = flat(sectionBody(/^### Capturing evidence for an arm/) ?? "");

  const unknownPidSentence =
    "On macOS the unknown-PID reason is `engine PID unknown; proc_pid_rusage I/O and lifetime peak-footprint counters need the engine process id`; on Linux it is `engine PID unknown; per-process I/O and VmHWM counters need the engine process id`; platforms other than Linux and macOS record their no-reader platform reasons whether or not `--pid` is given.";

  test("R1 the evidence doc pins the platform-aware unknown-PID sentence", () => {
    expect(doc).toContain("### Capturing evidence for an arm");
    expect(sec).toContain(unknownPidSentence);
  });

  test("R2 createPerfHostReaders names the darwin proc_pid_rusage counters", () => {
    expect(hostReadersBody).toContain(
      "proc_pid_rusage I/O and lifetime peak-footprint counters need the engine process id",
    );
  });

  test("G1 guard: the source keeps the unknown-pid validation needles", () => {
    expect(hostReadersBody).toContain("opts.pid === null");
    expect(hostReadersBody).toContain("engine PID unknown");
  });

  test("G2 guard: the other-platform peak-RSS reason still appears exactly once", () => {
    expect(readersSrc.split("no peak-RSS reader on ${platform}").length - 1).toBe(1);
  });

  test("G3 guard: the evidence doc keeps the unknown-engine-PID pointer", () => {
    expect(sec).toContain(
      "with a reason naming the unknown engine PID (`createPerfHostReaders`, `packages/eval/src/perf/readers.ts`).",
    );
  });
});
