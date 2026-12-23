// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { calibrateMeasuredEnvelope, type MeasuredEnvelope } from "../../../src/resources/memory.js";
import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(
  sectionBody(/^### Arguments, output and refusals of admit calibrate and calibration-key$/) ?? "",
);

const admitCalibrateSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/admit-calibrate.ts"));
const admitSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/admit.ts"));
const measuredMemorySrc = readOrEmpty(
  join(REPO, "packages/fleet-supervisor/src/measured-memory.ts"),
);
const memorySrc = readOrEmpty(join(REPO, "packages/core/src/resources/memory.ts"));

const CALIBRATION_REFUSALS = [
  "invalid-input",
  "invalid-key",
  "insufficient-samples",
  "unknown-device",
] as const satisfies readonly Extract<MeasuredEnvelope, { known: false }>["reason"][];
const _complete: [
  Exclude<
    Extract<MeasuredEnvelope, { known: false }>["reason"],
    (typeof CALIBRATION_REFUSALS)[number]
  >,
] extends [never]
  ? true
  : false = true;

describe("#522 admit calibrate and calibration-key arguments, output and refusals", () => {
  test("D1: section placement is between memory envelopes and residency lifecycle states", () => {
    const heading = doc.indexOf(
      "\n### Arguments, output and refusals of admit calibrate and calibration-key\n",
    );
    const prev = doc.indexOf("\n### Recording a measured memory envelope\n");
    const next = doc.indexOf("\n### Residency lifecycle states\n");
    const anchor = doc.indexOf("`admit measure` RSS cache remains separate.");

    expect(heading, "section heading").toBeGreaterThanOrEqual(0);
    expect(prev, "measured memory envelope heading").toBeGreaterThanOrEqual(0);
    expect(next, "residency lifecycle heading").toBeGreaterThanOrEqual(0);
    expect(anchor, "admit measure RSS-cache anchor").toBeGreaterThanOrEqual(0);
    expect(prev, "memory envelope heading before anchor").toBeLessThan(anchor);
    expect(anchor, "anchor before section heading").toBeLessThan(heading);
    expect(heading, "section before residency lifecycle states").toBeLessThan(next);
  });

  test("D2: exact operator-facing sentences are documented", () => {
    for (const sentence of [
      "Part of #522.",
      "`llamactl admit` with no arguments prints its usage on stdout and exits 2; `-h` or `--help` prints it and exits 0.",
      "`llamactl admit calibrate <local-evidence.json>` takes exactly one argument.",
      "When that argument is `-h` or `--help` it prints its usage on stdout and exits 0; no argument, or more than one, prints the same usage on stderr and exits 2.",
      "An unreadable file or invalid JSON prints `admit calibrate: unable to read evidence (<error>)` and exits 2.",
      "A report that fails the schema prints `admit calibrate: invalid evidence (<details>)` and exits 2.",
      "an unknown field in the report, `key`, `samples`, a sample or `options` is refused",
      "A refusal prints `admit calibrate: <reason>` and exits 1 (",
      "A store write failure prints `admit calibrate: unable to record evidence (<error>)` and exits 1.",
      "Any `ok` sample with a non-blank `source` has a negative or non-finite `processBytes`, `processDeviceBytes`, `sharedDeviceBytes` or `observedAtMs`; this check covers every such sample, including one that would otherwise be skipped for null `processBytes`.",
      "A disjoint sample's `processBytes` plus `processDeviceBytes` is not finite.",
      "The envelope (peak plus overhead) is not finite.",
      "`Recorded <bytes> bytes in <path>`",
      "`Kept existing calibration in <path>`",
      "the stored row for the same key has a later measurement time (the latest usable sample's `observedAtMs`), or the same time with an equal or larger envelope",
      "blank (after trimming)",
      "a `draft` speculative mode with a blank `artifactRevision`",
      "(including a sample that omits `deviceAccounting`)",
      "`--node` does not redirect `admit calibrate`: it always writes `measured-calibrations.sqlite` on the host that runs the command.",
      "Otherwise it prints `Usage: llamactl --node <owner> admit calibration-key <workload>` on stderr and exits 2.",
      "the current context's default node does not count",
      "Any failure prints `admit calibration-key: <message>` and exits 1, including the deadline `node '<node>' did not answer within <ms> ms`.",
      "prints the owner's result as one line of JSON on stdout and exits 0",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
    for (const reason of CALIBRATION_REFUSALS) {
      expect(section, reason).toContain(`\`${reason}\``);
    }
    expect(/\.ts:\d/.test(section), "no file:line citations").toBe(false);
  });

  test("D3: cited repository paths are exact and exist", () => {
    const expected = [
      "packages/cli/src/commands/admit-calibrate.ts",
      "packages/cli/src/commands/admit.ts",
      "packages/fleet-supervisor/src/measured-memory.ts",
      "packages/core/src/resources/memory.ts",
    ];
    const cited = [...section.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1])
      .filter((token): token is string => token !== undefined)
      .filter(
        (token) =>
          /^(?:packages|docs)\//.test(token) || token.endsWith(".ts") || token.endsWith(".md"),
      );

    expect([...new Set(cited)].sort()).toEqual([...expected].sort());
    for (const path of expected) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });

  test("S1: admit calibration source pins remain wired", () => {
    for (const needle of [
      "Usage: llamactl admit calibrate <local-evidence.json>",
      "admit calibrate: unable to read evidence (",
      "admit calibrate: invalid evidence (",
      "admit calibrate: ${result.reason}",
      "admit calibrate: unable to record evidence (",
      "Recorded ${String(result.envelope.envelopeBytes)} bytes in ${path}\\n",
      "Kept existing calibration in ${path}\\n",
      "z.strictObject(",
      "return 2;",
    ]) {
      expect(admitCalibrateSrc, needle).toContain(needle);
    }
    for (const [label, pattern] of [
      ["read failure exits 2", /unable to read evidence \(\$\{String\(error\)\}\)`\);\s*return 2;/],
      [
        "invalid evidence exits 2",
        /invalid evidence \(\$\{z\.prettifyError\(report\.error\)\}\)`\);\s*return 2;/,
      ],
      ["refusal exits 1", /`admit calibrate: \$\{result\.reason\}`\);\s*return 1;/],
      [
        "store write failure exits 1",
        /unable to record evidence \(\$\{String\(error\)\}\)`\);\s*return 1;/,
      ],
    ] as const) {
      expect(pattern.test(admitCalibrateSrc), label).toBe(true);
    }
    expect(admitCalibrateSrc, "calibrate does not consult global flags").not.toContain(
      "getGlobals",
    );

    for (const needle of [
      "Usage: llamactl --node <owner> admit calibration-key <workload>\\n",
      '"admit calibration-key: " + (error as Error).message',
      '!node || node === "all"',
      "return target === undefined ? 2 : 0;",
    ]) {
      expect(admitSrc, needle).toContain(needle);
    }
    expect(
      /admit calibration-key <workload>\\n"\);\s*return 2;/.test(admitSrc),
      "calibration-key usage exits 2",
    ).toBe(true);
    expect(
      /"admit calibration-key: " \+ \(error as Error\)\.message \+ "\\n"\);\s*return 1;/.test(
        admitSrc,
      ),
      "calibration-key failure exits 1",
    ).toBe(true);

    for (const needle of [
      '"measured-calibrations.sqlite"',
      "WHERE excluded.measured_at_ms > measured_calibrations.measured_at_ms",
      "AND excluded.envelope_bytes > measured_calibrations.envelope_bytes",
      "!Number.isFinite(envelope.envelopeBytes)",
    ]) {
      expect(measuredMemorySrc, needle).toContain(needle);
    }

    expect(memorySrc).toContain('return draftRev === "" ? null : ["draft", draftRev];');
    expect(memorySrc).toContain('deviceAccounting: accounting ?? "disjoint"');
    expect(memorySrc).toContain('return Number.isFinite(total) ? total : "invalid-input";');
  });

  test("B1: an otherwise skipped ok sample with a negative reading refuses as invalid-input", () => {
    const key = { managedLaunchDigest: "a".repeat(64) };
    const options = { minSamples: 1, overheadFraction: 0 };
    const usable = {
      status: "ok" as const,
      source: "s",
      observedAtMs: 1,
      processBytes: 100,
      processDeviceBytes: 0,
      sharedDeviceBytes: null,
    };
    const skipped = {
      status: "ok" as const,
      source: "s",
      observedAtMs: 1,
      processBytes: null,
      processDeviceBytes: null,
      sharedDeviceBytes: null,
    };
    expect(calibrateMeasuredEnvelope({ key, samples: [usable, skipped], options }).known).toBe(
      true,
    );
    expect(
      calibrateMeasuredEnvelope({
        key,
        samples: [usable, { ...skipped, processDeviceBytes: -5 }],
        options,
      }),
    ).toEqual({ known: false, reason: "invalid-input" });
  });
});
