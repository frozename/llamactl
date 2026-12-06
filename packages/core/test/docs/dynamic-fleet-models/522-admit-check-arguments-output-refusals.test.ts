// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(sectionBody(/^### Arguments, output and refusals of the admit check$/) ?? "");

const admitSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/admit.ts"));
const policySrc = readOrEmpty(join(REPO, "packages/fleet-supervisor/src/policy.ts"));
const measuredMemorySrc = readOrEmpty(
  join(REPO, "packages/fleet-supervisor/src/measured-memory.ts"),
);
const nodeProbeSrc = readOrEmpty(join(REPO, "packages/fleet-supervisor/src/node-probe.ts"));
const admissionSrc = readOrEmpty(join(REPO, "packages/remote/src/workload/admission.ts"));

const SENTENCES = [
  "Part of #522.",
  "`llamactl admit <workload-name-or-yaml-path> [flags]` is a local dry run: it starts nothing and writes nothing.",
  "A target ending in `.yaml` is read as a path; any other target reads `templates/workloads/<target>.yaml` relative to the current directory.",
  "`--headroom-mb=<n>` (default 1024), `--safety-factor=<f>` (default 1.3, alias `--overhead-factor=<f>`), `--compressor-max-mb=<n>` (off by default), `--json` and `--quiet`",
  "Only the `=` forms are read; any other argument, including `--headroom-mb 512` with a space or an unknown flag, is silently ignored.",
  "A value that is not a finite non-negative number prints `admit: <flag> must be a finite non-negative number (got <value>)` on stderr and exits 2 before the manifest is read.",
  "An empty value such as `--headroom-mb=` reads as 0 and is accepted.",
  "An unreadable file or invalid YAML prints `admit: failed to read <path>: <message>` and exits 2.",
  "A manifest that declares neither prints `admit: <name>: spec.resources must declare expectedMemoryGiB or residentGiB — cannot project headroom` and exits 2",
  "When both are declared the larger is charged.",
  "`<spec.target.value>::` for a ModelRun and `<spec.hostedModels[0].rel>::` for a ModelHost",
  "`LLAMACTL_MEASURED_MEMORY_PATH`",
  "peak × 1.05",
  "declared GiB × safety factor",
  "`projected_free_below_headroom`",
  "`compressor_above_threshold`",
  "The headroom check runs first.",
  "Exit 0 means ALLOW and exit 1 means DENY.",
  "`--json` wins over `--quiet`.",
  "`allow <name>`",
  "`deny <name> — <reason> (projected_free=<x>GiB, min=<y>GiB)`",
  "`[source: measured]`",
  "`[source: declared]`",
  "`--node` is ignored",
] as const;

describe("#522 the admit check arguments, output and refusals", () => {
  test("D1: section placement is between admit calibrate and residency lifecycle states", () => {
    const heading = doc.indexOf("\n### Arguments, output and refusals of the admit check\n");
    const prev = doc.indexOf(
      "\n### Arguments, output and refusals of admit calibrate and calibration-key\n",
    );
    const next = doc.indexOf("\n### Residency lifecycle states\n");

    expect(heading, "section heading").toBeGreaterThanOrEqual(0);
    expect(prev, "admit calibrate heading").toBeGreaterThanOrEqual(0);
    expect(next, "residency lifecycle heading").toBeGreaterThanOrEqual(0);
    expect(prev, "admit calibrate heading before section").toBeLessThan(heading);
    expect(heading, "section before residency lifecycle states").toBeLessThan(next);
  });

  test("D2: exact operator-facing sentences are documented", () => {
    for (const sentence of SENTENCES) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("D3: quoted strings remain wired in source", () => {
    for (const needle of [
      "must be a finite non-negative number (got ",
      "failed to read ",
      "spec.resources must declare expectedMemoryGiB or residentGiB — cannot project headroom",
      "--overhead-factor=",
      "--compressor-max-mb=",
      "headroomMb: 1024",
      "safetyFactor: 1.3",
      "`allow ${name}`",
      "(projected_free=",
      "[source: measured]",
      "[source: declared]",
      "measuredPeakMb: measured?.peakMb ?? null",
      "compressorMaxMb: opts.compressorMaxMb ?? null",
      "return val ? `${val}::` : undefined",
      "return rel ? `${rel}::` : undefined",
    ]) {
      expect(admitSrc, needle).toContain(needle);
    }
    for (const needle of [
      '"projected_free_below_headroom"',
      '"compressor_above_threshold"',
      "input.measuredPeakMb * 1.05",
      "input.safetyFactor ?? 1.3",
    ]) {
      expect(policySrc, needle).toContain(needle);
    }
    for (const needle of ["LLAMACTL_MEASURED_MEMORY_PATH", "/.llamactl/measured-memory.json"]) {
      expect(measuredMemorySrc, needle).toContain(needle);
    }
    for (const needle of ['"Pages free"', "MemAvailable"]) {
      expect(nodeProbeSrc, needle).toContain(needle);
    }
    expect(admissionSrc).toContain("Math.max(resident, expected)");
  });

  test("D4: cited repository paths are exact and exist", () => {
    const expected = [
      "packages/cli/src/commands/admit.ts",
      "packages/fleet-supervisor/src/policy.ts",
      "packages/fleet-supervisor/src/measured-memory.ts",
      "packages/fleet-supervisor/src/node-probe.ts",
      "packages/remote/src/workload/admission.ts",
    ];
    const cited = [...section.matchAll(/`(packages\/[^`]+\.ts)`/g)].map((match) => match[1]);

    for (const path of expected) {
      expect(cited, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
