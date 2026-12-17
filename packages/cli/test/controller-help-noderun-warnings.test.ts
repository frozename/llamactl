import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  invalidNodeRunLines,
  nodeRunReportLines,
  runController,
  shadowedNodeRunLines,
} from "../src/commands/controller.js";

// #519: the controller help must document the NodeRun pass and its advisory
// knob / shadowed-file / invalid-file warning lines. These are RED until the
// USAGE text catches up with the line shapes the code already emits.

const R1_SENTENCE =
  "Each pass also reconciles every NodeRun manifest and prints a 'noderun/<name> on <node>: <phase>' line for it on stdout.";
const R2_SENTENCE =
  "Each knob warning on that NodeRun follows as a 'noderun/<name> on <node>: warning: <text>' line: spec.budget or spec.residency on a NodeRun whose metadata.name differs from spec.node, or a spec.budget.memoryGiB that makes spec.residency.safetyMarginRatio inert.";
const R3_SENTENCE =
  "A NodeRun file shadowed by another file with the same metadata.name, or one that fails NodeRun validation, gets a 'noderun file <file>: warning: <text>' line.";
const R4_SENTENCE =
  "These warnings are advisory: they never refuse anything and, unlike reconcile errors, repeat on every pass while their cause remains.";
const R5_SENTENCE =
  "A workload kept down by the llamactl.io/idle-evicted-at hold logs its action with the hold time and 'run llamactl residency release-idle <name> to resume'.";
const COUNTDOWN_HELP_SENTENCE =
  "an evict refusal under minResidencySeconds or switchCooldownSeconds counts as the same message while only its countdown changes";

const spies: { mockRestore: () => void }[] = [];

afterEach((): void => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

interface HelpOutput {
  code: number;
  stdout: string;
  stderr: string;
}

async function captureControllerHelp(argv: string[]): Promise<HelpOutput> {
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
  const code = await runController(argv);
  return {
    code,
    stdout: stdoutChunks.join("").replaceAll(/\s+/g, " "),
    stderr: stderrChunks.join("").replaceAll(/\s+/g, " "),
  };
}

describe("controller help documents the NodeRun pass (#519)", () => {
  test("R1: --help documents the per-pass NodeRun report line", async () => {
    const help = await captureControllerHelp(["--help"]);

    expect(help.code).toBe(0);
    expect(help.stdout).toContain(R1_SENTENCE);
  });

  test("R2: --help documents the knob warning line and its causes", async () => {
    const help = await captureControllerHelp(["--help"]);

    expect(help.code).toBe(0);
    expect(help.stdout).toContain(R2_SENTENCE);
  });

  test("R3: --help documents shadowed and invalid NodeRun file warnings", async () => {
    const help = await captureControllerHelp(["--help"]);

    expect(help.code).toBe(0);
    expect(help.stdout).toContain(R3_SENTENCE);
  });

  test("R4: --help states the warnings are advisory and repeat every pass", async () => {
    const help = await captureControllerHelp(["--help"]);

    expect(help.code).toBe(0);
    expect(help.stdout).toContain(R4_SENTENCE);
  });

  test("R5: --help documents the idle-evicted hold log line", async () => {
    const help = await captureControllerHelp(["--help"]);

    expect(help.code).toBe(0);
    expect(help.stdout).toContain(R5_SENTENCE);
  });

  test("R6: 'serve --help' prints the same USAGE, including the NodeRun report line", async () => {
    const help = await captureControllerHelp(["serve", "--help"]);

    expect(help.code).toBe(0);
    expect(help.stdout).toContain(R1_SENTENCE);
  });

  test("G1: nodeRunReportLines emits the phase line then one warning line per warning", () => {
    const lines = nodeRunReportLines(
      {
        name: "gpu1",
        node: "gpu2",
        phase: "Converged",
        actions: 0,
        errors: 0,
        warnings: ["W"],
      },
      "T",
    );

    expect(lines).toEqual([
      "[T] noderun/gpu1 on gpu2: Converged",
      "[T] noderun/gpu1 on gpu2: warning: W",
    ]);
  });

  test("G2: shadowed and invalid NodeRun file lines carry the 'noderun file <file>: warning:' shape", () => {
    const shadowed = shadowedNodeRunLines(
      [{ file: "dup.yaml", name: "gpu1", shadowedBy: "gpu1.yaml" }],
      "T",
    );
    const invalid = invalidNodeRunLines(
      [{ file: "broken.yaml", name: "gpu1", node: "gpu1", error: "spec.residency: bad" }],
      "T",
    );

    expect(shadowed).toHaveLength(1);
    expect(shadowed[0]?.startsWith("[T] noderun file dup.yaml: warning: ")).toBe(true);
    expect(invalid).toHaveLength(1);
    expect(invalid[0]?.startsWith("[T] noderun file broken.yaml: warning: ")).toBe(true);
  });

  test("G3: serve help keeps the existing countdown folding sentence in the same USAGE", async () => {
    // The R6 check runs against this same serve --help output; this guard pins
    // that the fix keeps the pre-existing countdown sentence alongside it.
    const help = await captureControllerHelp(["serve", "--help"]);

    expect(help.code).toBe(0);
    expect(help.stdout).toContain(COUNTDOWN_HELP_SENTENCE);
  });
});
