import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { runEnable } from "../src/commands/enable.js";

// #519: the enable help must document the advisory 'enable: warning: <text>'
// lines it already prints. These are RED until the USAGE text catches up.

const E1_SENTENCE =
  "Before the result line, even before a refusal, enabling a ModelRun that is not a spec.gateway manifest, or a ModelHost, prints advisory 'enable: warning: <text>' lines on stderr.";
const E2_SENTENCE =
  "There is one for each NodeRun named after the manifest's spec.node, or with that spec.node, whose spec.budget or spec.residency is keyed by a metadata.name that differs from its spec.node, then one when the NodeRun named after spec.node sets spec.budget.memoryGiB next to spec.residency.safetyMarginRatio, which makes the ratio inert.";
const E3_SENTENCE = "The warnings never change the exit code, and --managed enable prints none.";

const spies: { mockRestore: () => void }[] = [];

afterEach((): void => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

interface CapturedStreams {
  code: number;
  stdoutChunks: string[];
  stderrChunks: string[];
}

function spyOnStreams(): { stdoutChunks: string[]; stderrChunks: string[] } {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdout = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  });
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  spies.push(stdout, stderr);
  return { stdoutChunks, stderrChunks };
}

describe("enable help documents the knob warnings (#519)", () => {
  test("E1: --help documents the advisory warning lines on stderr", async () => {
    const { stdoutChunks } = spyOnStreams();

    const code = await runEnable(["--help"]);

    expect(code).toBe(0);
    expect(stdoutChunks.join("").replaceAll(/\s+/g, " ")).toContain(E1_SENTENCE);
  });

  test("E2: --help documents which NodeRuns produce which warnings", async () => {
    const { stdoutChunks } = spyOnStreams();

    const code = await runEnable(["--help"]);

    expect(code).toBe(0);
    expect(stdoutChunks.join("").replaceAll(/\s+/g, " ")).toContain(E2_SENTENCE);
  });

  test("E3: --help states the warnings never change the exit code and --managed prints none", async () => {
    const { stdoutChunks } = spyOnStreams();

    const code = await runEnable(["--help"]);

    expect(code).toBe(0);
    expect(stdoutChunks.join("").replaceAll(/\s+/g, " ")).toContain(E3_SENTENCE);
  });

  test("E4: no-arg invocation prints the same usage (exit 1) and documents E1", async () => {
    const { stdoutChunks, stderrChunks } = spyOnStreams();

    const code = await runEnable([]);

    expect(code).toBe(1);
    expect(stdoutChunks.join("").replaceAll(/\s+/g, " ")).toContain(E1_SENTENCE);
    expect(stderrChunks.join("")).toBe("");
  });

  test("G1: warning lines precede a refusal message on stderr and the exit code is kept", async () => {
    const { stdoutChunks, stderrChunks } = spyOnStreams();

    const code = await runEnable(["x"], {
      setWorkloadEnabled: (): Promise<{
        code: number;
        message: string;
        warnings: string[];
      }> =>
        Promise.resolve({
          code: 1,
          message: "enable: boom\n",
          warnings: ["W1", "W2"],
        }),
    });

    expect(code).toBe(1);
    expect(stderrChunks.join("")).toBe("enable: warning: W1\nenable: warning: W2\nenable: boom\n");
    expect(stdoutChunks.join("")).toBe("");
  });

  test("G2: a clean enable writes the warning to stderr and the result line to stdout", async () => {
    const { stdoutChunks, stderrChunks } = spyOnStreams();

    const code = await runEnable(["x"], {
      setWorkloadEnabled: (): Promise<{
        code: number;
        message: string;
        warnings: string[];
      }> =>
        Promise.resolve({
          code: 0,
          message: "enabled modelrun/x\n",
          warnings: ["W"],
        }),
    });

    expect(code).toBe(0);
    expect(stderrChunks.join("")).toBe("enable: warning: W\n");
    expect(stdoutChunks.join("")).toBe("enabled modelrun/x\n");
  });
});
