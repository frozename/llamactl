// Part of #522: qualification evidence argument refusals slice.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const CLI_PATH = "packages/cli/src/commands/qualification.ts";
const EVAL_PATH = "packages/eval/src/qualification/evidence.ts";
const cli = readOrEmpty(join(REPO, CLI_PATH));
const evalSrc = readOrEmpty(join(REPO, EVAL_PATH));
const HEADING = "### Argument refusals for qualification evidence";
const S = flat(sectionBody(/^### Argument refusals for qualification evidence$/) ?? "");

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

describe("#522 qualification evidence argument refusals", () => {
  // Kills: the section being dropped or moved outside the qualification reference flow.
  test("is placed after the qualification output section and before the MCP flag section", () => {
    const at = doc.indexOf(HEADING);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeGreaterThan(doc.indexOf("### Reading `llamactl qualification` output"));
    expect(at).toBeLessThan(
      doc.indexOf("### Qualification flags in the MCP promotions and bench history tools"),
    );
  });

  // Kills: a cited path or function name being renamed without the doc following.
  test("cites pinned source paths and implementation names", () => {
    expect(existsSync(join(REPO, CLI_PATH)), CLI_PATH).toBe(true);
    expect(existsSync(join(REPO, EVAL_PATH)), EVAL_PATH).toBe(true);
    expectNeedles(S, [
      `\`${CLI_PATH}\``,
      `\`${EVAL_PATH}\``,
      "`evidenceCommand`",
      "`parseArgs`",
      "`readJsonFile`",
      "`readMatrixCellRows`",
    ]);
  });

  // Kills: positional arguments being accepted, required flags being skipped or reordered, or usage being printed for a missing flag.
  test("documents positional and required-flag refusals", () => {
    const body = enclosingBody(cli, "function evidenceCommand(");
    expect(body.length).toBeGreaterThan(0);
    expectNeedles(body, [
      "unexpected positional argument '${first}'\\n\\n${USAGE}",
      'requiredFlag("evidence", flags, "--db")',
      'requiredFlag("evidence", flags, "--model")',
      'requiredFlag("evidence", flags, "--map")',
    ]);
    const dbAt = body.indexOf('requiredFlag("evidence", flags, "--db")');
    const modelAt = body.indexOf('requiredFlag("evidence", flags, "--model")');
    const mapAt = body.indexOf('requiredFlag("evidence", flags, "--map")');
    expect(dbAt).toBeLessThan(modelAt);
    expect(modelAt).toBeLessThan(mapAt);

    const requiredBody = enclosingBody(cli, "function requiredFlag(");
    expect(requiredBody.length).toBeGreaterThan(0);
    expectNeedles(requiredBody, [
      'if (value === undefined || value === "")',
      "qualification ${verb}: ${name} is required\\n",
    ]);

    expectNeedles(S, [
      "`qualification evidence: unexpected positional argument '<arg>'`",
      "followed by the usage",
      "`qualification evidence: --db is required`",
      "`--model`",
      "`--map`",
      "in that order",
      "an empty value counts as missing",
      "without the usage",
    ]);
  });

  // Kills: baseline pair validation moving after file or db reads, map errors losing their path, or the db error losing its cause.
  test("documents baseline pair, map and db refusals before the matrix db opens", () => {
    const body = enclosingBody(cli, "function evidenceCommand(");
    expect(body.length).toBeGreaterThan(0);
    expectNeedles(body, [
      '"qualification evidence: --baseline-model needs --baseline-run-id\\n"',
      'readJsonFile("map", mapPath)',
      "new Database(dbPath, { readonly: true })",
      "cannot read matrix db '${dbPath}': ${message}",
    ]);
    const baselineAt = body.indexOf(
      '"qualification evidence: --baseline-model needs --baseline-run-id\\n"',
    );
    const mapReadAt = body.indexOf('readJsonFile("map", mapPath)');
    const invalidMapAt = body.indexOf("invalid map file '${mapPath}'");
    const databaseAt = body.indexOf("new Database(dbPath");
    expect(baselineAt).toBeLessThan(mapReadAt);
    expect(mapReadAt).toBeLessThan(invalidMapAt);
    expect(invalidMapAt).toBeLessThan(databaseAt);

    const readBody = enclosingBody(cli, "function readJsonFile(");
    expect(readBody.length).toBeGreaterThan(0);
    expectNeedles(readBody, [
      "cannot read ${label} file '${path}'",
      "invalid JSON in ${label} file '${path}'",
    ]);

    const matrixBody = enclosingBody(evalSrc, "export function readMatrixCellRows(");
    expect(matrixBody.length).toBeGreaterThan(0);
    expect(matrixBody).toContain("FROM matrix_runs");

    expectNeedles(S, [
      "`qualification evidence: --baseline-model needs --baseline-run-id`",
      "`qualification evidence: cannot read map file '<path>'`",
      "`qualification evidence: invalid JSON in map file '<path>'`",
      "`qualification evidence: cannot read matrix db '<path>': <message>`",
      "`matrix_runs`",
      "before the matrix db is opened",
    ]);
  });

  // Kills: cell refusals losing their n_rows rule, baseline-only reporting, or the final schema refusal.
  test("documents cell refusals and the final evidence schema refusal", () => {
    const fromCells = enclosingBody(evalSrc, "export function qualificationEvidenceFromCells(");
    expect(fromCells.length).toBeGreaterThan(0);
    expectNeedles(fromCells, [
      "selected === undefined || selected.n_rows <= 0",
      "if (!candidateByWorkload.has(w)) continue;",
      'return { ok: false, reason: "missing-cells", missing: allMissing };',
      'return { ok: false, reason: "baseline-is-candidate", workloads: baselineIsCandidate };',
      "return { ok: true, evidence: parsePromotionEvidence(evidence) };",
    ]);
    const missingAt = fromCells.indexOf('reason: "missing-cells"');
    const sameAt = fromCells.indexOf('reason: "baseline-is-candidate"');
    const parseAt = fromCells.indexOf("parsePromotionEvidence(evidence)");
    expect(missingAt).toBeLessThan(sameAt);
    expect(sameAt).toBeLessThan(parseAt);

    const body = enclosingBody(cli, "function evidenceCommand(");
    expect(body).toContain('invalid evidence from matrix cells: ${messages.join("; ")}');

    expectNeedles(S, [
      "has with `n_rows` of 0 or less",
      "reported only for a workload that has a candidate cell",
      "missing cells are checked first",
      "`parsePromotionEvidence`",
      "`qualification evidence: invalid evidence from matrix cells: <issues>`",
    ]);
    expect(S).not.toContain("The cell refusals come last");
  });

  // Kills: --json being parsed as a value, valued flags losing their next-token consumption, a VALUE_FLAGS entry being added or dropped without the doc following, or the doc scoping VALUE_FLAGS to evidence alone.
  test("documents valued flag parsing and next-token consumption", () => {
    const consumeBody = enclosingBody(cli, "function consumeFlagToken(");
    expect(consumeBody.length).toBeGreaterThan(0);
    expectNeedles(consumeBody, [
      "const valued = VALUE_FLAGS.has(key);",
      'if (!valued) return { key, value: "", steps: 1, valued };',
      'return { key, value: next ?? "", steps: next === undefined ? 1 : 2, valued };',
    ]);

    const parseBody = enclosingBody(cli, "function parseArgs(");
    expect(parseBody.length).toBeGreaterThan(0);
    expect(parseBody).toContain('if (token === "--json") {');

    // Pin the full membership and size of VALUE_FLAGS from the source.
    const setMatch = /const VALUE_FLAGS = new Set\(\[([^\]]*)\]\);/.exec(cli);
    expect(setMatch).not.toBeNull();
    const members = [...(setMatch?.[1] ?? "").matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]);
    const evidenceFlags = [
      "--db",
      "--model",
      "--map",
      "--run-id",
      "--baseline-run-id",
      "--baseline-model",
    ];
    const ignoredValued = ["--reason", "--author", "--evidence", "--policy"];
    expect(members).toEqual([...ignoredValued, ...evidenceFlags]);
    expect(members).toHaveLength(10);

    // evidenceCommand reads exactly the six evidence flags and none of the other four.
    const body = enclosingBody(cli, "function evidenceCommand(");
    for (const flag of evidenceFlags) {
      expect(body, flag).toContain(`"${flag}"`);
    }
    for (const flag of ignoredValued) {
      expect(body, flag).not.toContain(`"${flag}"`);
    }

    expectNeedles(S, [
      "`parseArgs` is shared by every `qualification` subcommand",
      "`VALUE_FLAGS` set has ten entries: `--reason`, `--author`, `--evidence`, `--policy`, `--db`, `--model`, `--map`, `--run-id`, `--baseline-run-id` and `--baseline-model`",
      "`evidence` reads only the last six",
      "The other four, `--reason`, `--author`, `--evidence` and `--policy`, also consume the next token as their value, and `evidence` then silently ignores them",
      "`--policy p.json` is accepted, and `p.json` is not a positional argument",
      "A flag outside `VALUE_FLAGS` is also silently ignored, not refused, but it does not consume the next token",
      "`--<flag>=<value>`",
      "`--json`",
      "always prints JSON",
      "consumes the next token even when it starts with `--`",
      "`--db --model m-a`",
      "`unexpected positional argument 'm-a'`",
      "an empty `--run-id` or `--baseline-run-id`",
    ]);
    expect(S).not.toContain("six valued flags");
  });
});
