import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
// Part of #522: promote-fastest-vision-model runbook arguments and output
import { MACHINE_PROFILES } from "../../../src/types.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(sectionBody(/^### Running the promote-fastest-vision-model runbook$/) ?? "");
const RUNBOOK_CLI = readOrEmpty(join(REPO, "packages/cli/src/commands/runbook.ts"));
const HARNESS = readOrEmpty(join(REPO, "packages/agents/src/harness.ts"));
const VISION = readOrEmpty(
  join(REPO, "packages/agents/src/runbooks/promote-fastest-vision-model.ts"),
);
const REGISTRY = readOrEmpty(join(REPO, "packages/agents/src/runbooks/index.ts"));
const MUT = readOrEmpty(join(REPO, "packages/mcp/src/tools/mutations.ts"));
const SYNC = readOrEmpty(join(REPO, "packages/mcp/src/tools/embersynth.ts"));

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
  }
}

describe("#522 promote-fastest-vision-model runbook arguments and output", () => {
  test("(1) section placement", () => {
    const heading = "### Running the promote-fastest-vision-model runbook";
    const previous = "### Reading `llamactl recommendations` output";
    const next = "### Reading the qualification flag in bench show, history and compare";

    expect(doc.split(heading).length - 1).toBe(1);
    const at = doc.indexOf(heading);
    expect(at).toBeGreaterThan(doc.indexOf(previous));
    expect(at).toBeLessThan(doc.indexOf(next));
  });

  test("(2) list and dispatch", () => {
    expect(RUNBOOK_CLI).toContain("process.stdout.write(`${r.name}\\t${r.description}\\n`)");
    expect(RUNBOOK_CLI).toContain("unknown runbook subcommand: ${sub}");
    expect(RUNBOOK_CLI).toContain('sub === "help"');

    const promoteAt = REGISTRY.indexOf("[promoteFastestVisionModel.name]");
    const auditAt = REGISTRY.indexOf("[auditFleet.name]");
    const costAt = REGISTRY.indexOf("[costSnapshot.name]");
    const drainAt = REGISTRY.indexOf("[drainNode.name]");
    const onboardAt = REGISTRY.indexOf("[onboardNewGpuNode.name]");
    for (const at of [promoteAt, auditAt, costAt, drainAt, onboardAt]) {
      expect(at).toBeGreaterThanOrEqual(0);
    }
    expect(promoteAt).toBeLessThan(auditAt);
    expect(auditAt).toBeLessThan(costAt);
    expect(costAt).toBeLessThan(drainAt);
    expect(drainAt).toBeLessThan(onboardAt);

    expectDocNeedles([
      "`llamactl runbook list`",
      "`<name>`, a tab and `<description>`",
      "`promote-fastest-vision-model`, `audit-fleet`, `cost-snapshot`, `drain-node` and `onboard-new-gpu-node`",
      "`unknown runbook subcommand: <subcommand>`",
    ]);
  });

  test("(3) run argument refusals", () => {
    expect(RUNBOOK_CLI).toContain("runbook run: name is required");
    expect(RUNBOOK_CLI).toContain("--params requires a JSON value");
    expect(RUNBOOK_CLI).toContain("--params must be a JSON object");
    expect(RUNBOOK_CLI).toContain("--params: invalid JSON (");
    expect(RUNBOOK_CLI).toContain("unknown flag: ${String(arg)}");
    expect(RUNBOOK_CLI).toContain('name.startsWith("--")');

    const consumeArg = enclosingBody(RUNBOOK_CLI, "function consumeRunbookArg(");
    expect(consumeArg).toMatch(
      /if \(arg === "--help" \|\| arg === "-h"\) \{\s+process\.stdout\.write\(USAGE\);\s+return null;/,
    );

    expect(HARNESS).toContain("unknown runbook: ${name}");
    expect(HARNESS).toContain("invalid params — ${parsed.error.message}");
    const runRunbookBody = enclosingBody(HARNESS, "export async function runRunbook<");
    const safeParseAt = runRunbookBody.indexOf("safeParse");
    const mountAt = runRunbookBody.indexOf("defaultToolClient()");
    expect(safeParseAt).toBeGreaterThanOrEqual(0);
    expect(mountAt).toBeGreaterThanOrEqual(0);
    expect(safeParseAt).toBeLessThan(mountAt);

    expectDocNeedles([
      "`runbook run: name is required`",
      "`--params requires a JSON value`",
      "`--params must be a JSON object`",
      "`--params: invalid JSON (<message>)`",
      "`unknown flag: <flag>`",
      "`runbook: unknown runbook: <name>`",
      "`runbook: runbook promote-fastest-vision-model: invalid params — <issues>`",
      "exits 1",
      "`--params=<json>`",
      "the last `--params` wins",
      "before any MCP tool is mounted",
      "`llamactl runbook run <name> --help` prints the usage on stdout and exits 1",
    ]);
  });

  test("(4) params and profiles", () => {
    for (const profile of MACHINE_PROFILES) expect(VISION).toContain(JSON.stringify(profile));
    expect(VISION).toContain("profile: ProfileSchema.optional()");
    expect(VISION).not.toContain(".strict(");

    expectDocNeedles([
      "`mac-mini-16g`, `balanced`, `macbook-pro-48g`, `large-128g`, `small-16g`, `standard-48g`, `large-64g` and `large-96g`",
      '`--params \'{"profile":"<profile>"}\'`',
      "unknown keys in `--params` are dropped",
      "misspelled `profile` key fans out to all eight profiles",
    ]);
  });

  test("(5) ranking and the bench.compare step", () => {
    expect(VISION).toContain('arguments: { classFilter: "multimodal", scopeFilter: "all" }');
    expect(VISION).toContain("Number.isFinite(Number.parseFloat(r.tuned.gen_tps))");
    expect(VISION).toContain('tier: row.qualificationStage === "degraded" ? 1 : 0');
    expect(VISION).toContain(".sort((a, b) => a.tier - b.tier || b.genTps - a.genTps)");
    expect(VISION).toContain("inspected: bench.length");
    expect(VISION).toContain("candidates: candidates.length");
    expect(VISION).toContain("top: candidates[0]?.row.rel ?? null");
    expect(VISION).toContain(
      "no installed multimodal models with a recorded bench run — pull + bench one first",
    );
    expect(VISION).toContain("promote-fastest-vision-model: top candidate ${top.rel}");

    expectDocNeedles([
      "`inspected`, `candidates`, `top`",
      "`excludedExperimental`",
      "`no installed multimodal models with a recorded bench run — pull + bench one first`",
      "`promote-fastest-vision-model: top candidate <rel>`",
      "stderr",
      "a recorded `gen_tps` of 0 is eligible",
    ]);
  });

  test("(6) promote and sync steps, dry run, failure, exit code", () => {
    expect(VISION).toContain(
      "llamactl.catalog.promote refused ${top.rel} for profile ${profile}: ${message}",
    );
    expect(VISION).toContain('typeof promoteResult.refused === "string"');

    const dryRunPayload = enclosingBody(MUT, "function promoteDryRunPayload(");
    expect(dryRunPayload).toContain("refused,");
    expect(dryRunPayload).toContain("`would refuse (${profile}, ${preset}) → ${rel}: ${refused}`");

    expect(SYNC).toContain("priorExists: !!existing");
    expect(SYNC).toContain("profiles: next.profiles.map((p) => p.id)");
    expect(SYNC).toContain("profiles: next.profiles.length");

    expect(RUNBOOK_CLI).toContain("JSON.stringify(result, null, 2)");
    expect(RUNBOOK_CLI).toContain("return result.ok ? 0 : 1;");
    expect(RUNBOOK_CLI).toContain("process.stderr.write(`runbook: ${(err as Error).message}\\n`)");

    const runRunbookBody = enclosingBody(HARNESS, "export async function runRunbook<");
    expect(runRunbookBody).toMatch(/catch \(err\) \{\s+return \{\s+ok: false,\s+steps: \[\],/);

    expectDocNeedles([
      "`llamactl.catalog.promote refused <rel> for profile <profile>: <reason>`",
      "`dryRun`, `file`, `prior`, `next` and `message`",
      "`priorExists`",
      "an array of profile ids",
      "a count",
      "no rollback",
      "before `llamactl.embersynth.sync`",
      "`steps` array is empty",
      "pretty-printed JSON on stdout",
      "exits 0 only when `ok` is true",
    ]);
  });

  test("(7) cited paths", () => {
    const paths = [
      "packages/cli/src/commands/runbook.ts",
      "packages/agents/src/harness.ts",
      "packages/agents/src/runbooks/promote-fastest-vision-model.ts",
      "packages/agents/src/runbooks/index.ts",
      "packages/mcp/src/tools/mutations.ts",
      "packages/mcp/src/tools/embersynth.ts",
      "packages/mcp/src/tools/reads.ts",
    ];

    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
      expect(S, path).toContain(`\`${path}\``);
    }
  });
});
