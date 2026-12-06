// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(sectionBody(/^### Arguments, output and refusals of admit measure$/) ?? "");

const measureSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/admit-measure.ts"));
const admitSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/admit.ts"));
const measuredMemorySrc = readOrEmpty(
  join(REPO, "packages/fleet-supervisor/src/measured-memory.ts"),
);
const directLifecycleSrc = readOrEmpty(
  join(REPO, "packages/remote/src/residency/direct-lifecycle.ts"),
);

const SENTENCES = [
  "Part of #522.",
  "`llamactl admit measure <workload-name-or-yaml-path> [flags]`",
  "With no arguments it prints its usage on stdout and exits 2; when the first argument is `-h` or `--help` it prints the same usage and exits 0.",
  "The `llamactl admit` usage does not list `admit measure`.",
  "`--port=<n>`, `--steady-state-seconds=<n>` (default 30) and `--samples=<n>` (default 6)",
  "Only the `=` forms are read; any other argument, including `--port 18000` with a space or an unknown flag, is silently ignored.",
  "`admit measure: invalid --port value (must be a positive integer 1–65535, got: <value>)`",
  "`--steady-state-seconds` and `--samples` are not validated",
  "`admit measure: invalid workload name: <target>`",
  "`admit measure: cannot read <path>: <message>`",
  "`admit measure: unsupported manifest kind '<kind>'`",
  "`admit measure: unsupported ModelHost engine '<engine>'`",
  "`admit measure: ModelHost spec.binary is required`",
  "`admit measure: ModelRun spec.extraArgs cannot carry <flag>;`",
  "`<spec.target.value>::` for a ModelRun and `<spec.hostedModels[0].rel>::` for a ModelHost",
  "`admit measure: <refusal>`",
  "up to 3 attempts",
  "`launching: <binary> ... --port <port>`",
  "`measured: <name>`",
  "`~/.llamactl/measured-memory.json`",
  "`LLAMACTL_MEASURED_MEMORY_PATH`",
  "`admit measure: process exited before health check passed`",
  "`admit measure: health check failed`",
  "`admit measure: no RSS samples collected (process may have exited too early)`",
  "`--node` is ignored",
] as const;

describe("#522 the admit measure arguments, output and refusals", () => {
  test("D1: section placement is between the admit check and residency lifecycle states", () => {
    const heading = doc.indexOf("\n### Arguments, output and refusals of admit measure\n");
    const prev = doc.indexOf("\n### Arguments, output and refusals of the admit check\n");
    const next = doc.indexOf("\n### Residency lifecycle states\n");

    expect(heading, "section heading").toBeGreaterThanOrEqual(0);
    expect(prev, "admit check heading").toBeGreaterThanOrEqual(0);
    expect(next, "residency lifecycle heading").toBeGreaterThanOrEqual(0);
    expect(prev, "admit check heading before section").toBeLessThan(heading);
    expect(heading, "section before residency lifecycle states").toBeLessThan(next);
  });

  test("D2: exact operator-facing sentences are documented", () => {
    for (const sentence of SENTENCES) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("D3: quoted strings remain wired in source", () => {
    for (const needle of [
      "invalid --port value (must be a positive integer 1–65535, got: ",
      "invalid workload name: ",
      "/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/",
      "cannot read ${manifestPath}: ",
      "unsupported manifest kind '",
      "unsupported ModelHost engine '",
      "ModelHost spec.binary is required",
      "ModelRun spec.extraArgs cannot carry ${override};",
      "const MAX_ADMIT_MEASURE_ATTEMPTS = 3;",
      "const FREE_PORT_SEARCH_WINDOW = 1000;",
      "let steadyStateSecs = 30;",
      "let samples = 6;",
      'healthPath = "/health";',
      'healthPath = "/v1/models";',
      '?? "llama-server"',
      "process exited before health check passed",
      '"admit measure: health check failed"',
      "no RSS samples collected (process may have exited too early)",
      "failed to spawn process (no PID)",
      "launch stderr (tail):",
      '"~/.llamactl/measured-memory.json"',
      'spawnSync("ps", ["-o", "rss=", "-p", String(pid)]',
    ]) {
      expect(measureSrc, needle).toContain(needle);
    }
    expect(admitSrc).toContain('case "measure":');
    const usageStart = admitSrc.indexOf("const USAGE = `");
    const usage = admitSrc.slice(usageStart + "const USAGE = `".length);
    const usageEnd = usage.indexOf("`;");
    expect(usageEnd).toBeGreaterThan(0);
    expect(usage.slice(0, usageEnd)).not.toContain("admit measure");
    for (const needle of [
      "export function writeMeasuredMemoryCache",
      "const updated = { ...existing, [modelKey]: entry };",
    ]) {
      expect(measuredMemorySrc, needle).toContain(needle);
    }
    expect(directLifecycleSrc).toContain("export function exclusiveGroupLaunchRefusal");
  });

  test("D4: cited repository paths are exact and exist", () => {
    const expected = [
      "packages/cli/src/commands/admit-measure.ts",
      "packages/cli/src/commands/admit.ts",
      "packages/cli/src/dispatcher.ts",
      "packages/fleet-supervisor/src/measured-memory.ts",
      "packages/remote/src/residency/direct-lifecycle.ts",
    ];
    const cited = [...section.matchAll(/`(packages\/[^`]+\.ts)`/g)].map((match) => match[1] ?? "");

    for (const path of expected) {
      expect(cited, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
    for (const path of cited) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
