// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(
  sectionBody(/^### Arguments, output and refusals of enable and disable$/) ?? "",
);

const enableSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/enable.ts"));
const disableSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/disable.ts"));
const setEnabledSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/setEnabled.ts"));
const dispatcherSrc = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));
const managedRuntimeSrc = readOrEmpty(join(REPO, "packages/core/src/residency/managed-runtime.ts"));
const applySrc = readOrEmpty(join(REPO, "packages/remote/src/workload/apply.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));

function slugifyHeading(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9 -]/g, "")
    .replaceAll(" ", "-");
}

describe("#522 enable and disable arguments, output and refusals", () => {
  test("D1: section placement is inside residency states before memory envelopes", () => {
    const headingAt = doc.indexOf("### Arguments, output and refusals of enable and disable");
    const signalsAt = doc.indexOf("Observable signals operators use today");
    const recordingAt = doc.indexOf("### Recording a measured memory envelope");
    const residencyAt = doc.indexOf("## Residency states and exclusion");

    expect(headingAt, "section heading").toBeGreaterThanOrEqual(0);
    expect(signalsAt, "signals anchor after residency states").toBeGreaterThan(residencyAt);
    expect(recordingAt, "memory-envelope anchor after residency states").toBeGreaterThan(
      residencyAt,
    );
    expect(headingAt, "section after observable signals").toBeGreaterThan(signalsAt);
    expect(headingAt, "section before memory envelopes").toBeLessThan(recordingAt);
  });

  test("D2: exact operator-facing sentences are documented", () => {
    for (const sentence of [
      "Part of #522.",
      "With no arguments the command prints its usage on stdout and exits 1; when the first argument is `-h` or `--help` it prints the same usage on stdout and exits 0.",
      "Only the first argument is checked for help and taken as the workload name, so `llamactl enable <name> --help` enables `<name>`; every later argument is ignored except `--managed`, which counts wherever it appears.",
      "Without `--managed`, `--node` does not choose where the toggle runs: the manifest's `spec.node` does.",
      "`use --managed --node <owner> to change this managed workload`",
      "`enable: workload not found: <workload>`",
      "`disable: workload not found: <workload>`",
      "`disable` stores the manifest with `spec.enabled: false` before the apply, so a refused stop leaves it stored disabled while the engine keeps serving.",
      "`enable` stores `spec.enabled: true` only after the apply succeeds, so a refused start leaves the stored manifest unchanged.",
      "`enabled <kind>/<workload>`",
      "`disabled <kind>/<workload>`",
      "`<verb>: admission refused: <reason>`",
      "`BudgetExceeded`, `BudgetUnknown` or `ReservationInvalid`",
      "`enable: --managed requires --node <owner>`",
      "The current context's default node does not count.",
      "`<action> <workload> on <owner>`",
      "`ManagedOwnerRequired`",
      "`enable` of a ModelRun that is not a `spec.gateway` manifest, or of a ModelHost, can print `enable: warning:` lines on stderr before the result line, even before a refusal: one for each mis-scoped NodeRun named by or matching the manifest's `spec.node`.",
      "`disable` never prints `enable: warning:` lines.",
      "Managed success prints `<action> <workload> on <owner>` on stdout, where `<action>` is what the owner reports and `<workload>` is the workload name as the owner reports it.",
    ]) {
      expect(section, sentence.slice(0, 80)).toContain(sentence);
    }
    expect(/\.ts:\d/.test(section), "no file:line citations").toBe(false);
  });

  test("D3: dynamic-residency links resolve to headings", () => {
    expect(section).toContain(
      "[dynamic-residency.md](dynamic-residency.md#noderun-residency-policy-knobs)",
    );
    expect(section).toContain(
      "[dynamic-residency.md](dynamic-residency.md#stage-1---manual-switch)",
    );

    const residencyHeadings = readOrEmpty(join(REPO, "docs/dynamic-residency.md"))
      .split("\n")
      .filter((line) => /^#{1,6} /.test(line))
      .map((line) => slugifyHeading(line.replace(/^#+ /, "")));

    for (const heading of ["NodeRun residency policy knobs", "Stage 1 - manual switch"]) {
      const slug = slugifyHeading(heading);
      expect(residencyHeadings, slug).toContain(slug);
    }
    expect(slugifyHeading("NodeRun residency policy knobs")).toBe("noderun-residency-policy-knobs");
    expect(slugifyHeading("Stage 1 - manual switch")).toBe("stage-1---manual-switch");
  });

  test("D4: exclusive-window runbook cross-references the section in step 6", () => {
    const runbook = flat(sectionBody(/^## Exclusive-window runbook/) ?? "");
    const crossReference =
      "What `enable` and `disable` print, refuse and store is in [Arguments, output and refusals of enable and disable](#arguments-output-and-refusals-of-enable-and-disable).";
    const stepAt = runbook.indexOf("6. ");
    const enableStepAt = runbook.indexOf(
      "`llamactl enable <name>`. This loads the stored manifest",
    );
    const waitAt = runbook.indexOf("Wait for the readiness probe");
    const at = runbook.indexOf(crossReference);
    const lowerBound = enableStepAt === -1 ? stepAt : enableStepAt;

    expect(at, "runbook cross-reference").toBeGreaterThanOrEqual(0);
    expect(lowerBound, "step 6 anchor").toBeGreaterThanOrEqual(0);
    expect(waitAt, "readiness-probe anchor").toBeGreaterThanOrEqual(0);
    expect(at, "cross-reference after step 6 enable text").toBeGreaterThan(lowerBound);
    expect(at, "cross-reference before readiness probe").toBeLessThan(waitAt);
  });

  test("D5: cited repository paths are exact and exist", () => {
    const expected = [
      "packages/cli/src/commands/enable.ts",
      "packages/cli/src/commands/disable.ts",
      "packages/cli/src/commands/setEnabled.ts",
      "packages/cli/src/dispatcher.ts",
      "packages/core/src/residency/managed-runtime.ts",
      "packages/remote/src/workload/apply.ts",
      "packages/remote/src/router.ts",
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

  test("S1: enable and disable source pins remain wired", () => {
    for (const [src, usage] of [
      [enableSrc, "Usage: llamactl enable <workload> [--managed --node <owner>]"],
      [disableSrc, "Usage: llamactl disable <workload> [--managed --node <owner>]"],
    ] as const) {
      expect(src).toContain('args[0] === "-h" || args[0] === "--help"');
      expect(src).toContain("return args.length === 0 ? 1 : 0;");
      expect(src).toContain("process.stdout.write(USAGE);");
      expect(src).toContain('args.includes("--managed")');
      expect(src).toContain(usage);
    }

    expect(enableSrc).toContain("enable: warning: ");
    expect(enableSrc).toContain("for (const warning of result.warnings ?? [])");
    expect(disableSrc, "disable prints no knob-scope warnings").not.toContain("warning");
    expect(setEnabledSrc, "shared toggle writes nothing to stderr").not.toContain("process.stderr");
    expect(setEnabledSrc, "shared toggle prints no warning lines").not.toContain("warning: ");
    expect(setEnabledSrc, "knob-scope warnings skipped on disable").toContain(
      'if (!enabled || (manifest.kind !== "ModelHost" && manifest.spec.gateway)) return undefined;',
    );
    for (const needle of [
      "workload not found: ",
      "admission refused: ",
      "--managed requires --node <owner>",
      "use --managed --node <owner> to change this managed workload",
      'if (!node || node === "local" || node === "all")',
      "`${result.action} ${result.name} on ${node}\\n`",
      '${enabled ? "enabled" : "disabled"} ${manifest.kind.toLowerCase()}/${name}',
      "if (manifest.spec.enabled && !result.error) save(manifest);",
      "if (manifest.spec.enabled && outcome.ok) save(manifest);",
    ]) {
      expect(setEnabledSrc, needle).toContain(needle);
    }
    expect(
      setEnabledSrc.split("if (!manifest.spec.enabled) save(manifest);").length - 1,
      "disabled intent saved before both applies",
    ).toBe(2);

    const setWorkloadEnabledBody = enclosingBody(
      setEnabledSrc,
      "export async function setWorkloadEnabled(",
    );
    const markerAt = setWorkloadEnabledBody.indexOf("hasManagedRuntimeMarker(");
    const depsAt = setWorkloadEnabledBody.indexOf("setWorkloadEnabledWithDeps(");
    expect(markerAt, "managed-runtime marker check").toBeGreaterThanOrEqual(0);
    expect(depsAt, "local toggle after marker check").toBeGreaterThan(markerAt);

    expect(managedRuntimeSrc).toContain('"managed-residency-v1"');
    expect(applySrc).toContain(
      'export type AdmissionRefusalReason = "BudgetExceeded" | "BudgetUnknown" | "ReservationInvalid";',
    );
    expect(dispatcherSrc).toContain('"--node": "nodeName"');
    expect(routerSrc).toContain("managedWorkloadSetEnabled: t.procedure");
    expect(routerSrc).toContain('message: "ManagedOwnerRequired"');
  });
});
