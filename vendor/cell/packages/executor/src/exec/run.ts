import { encodeDataPlaneError, formatTimeoutMarker } from "@cell/contract";

import type { ExecOptions, ExecResult } from "./types.js";

import { execute } from "./core.js";
import { ExecOutput } from "./output.js";
import { StderrLines } from "./stderr.js";

const encoder = new TextEncoder();
const seconds = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 3 });

/** Run one admitted exec and frame the output for the legacy SSH consumer. */
export async function runExec(options: ExecOptions): Promise<ExecResult> {
  const stderr = new StderrLines(options.stderr);
  const output = new ExecOutput(
    options,
    (bytes, count) => {
      stderr.push(bytes, count);
    },
    () => {
      stderr.finish();
    },
  );
  const completion = await execute(options, output);
  const protocol = (line: string): void => {
    options.stderr(encoder.encode(line));
  };
  if (stderr.needsSeparator) protocol("\n");
  if (completion.outputLimited) protocol("@@SANDBOX-OUTPUT-LIMIT@@\n");
  const { retireSlot } = completion;
  if (!completion.ok) {
    const { line, sshExit } = encodeDataPlaneError(completion.error);
    protocol(line);
    return { sshExit, retireSlot };
  }
  const { rc, secs, cpuS, peakRssKiB, timedOut } = completion.result;
  if (timedOut) protocol(`${formatTimeoutMarker(options.args.argv, options.args.timeoutS)}\n`);
  protocol(
    `@@SANDBOX-RC ${String(rc)} ${seconds.format(secs)} ${seconds.format(Math.max(0, cpuS))} ${String(peakRssKiB)}@@\n`,
  );
  return { sshExit: rc, retireSlot };
}
