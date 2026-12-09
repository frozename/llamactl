// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(
  sectionBody(/^### Running the audit-fleet runbook: params, steps and output$/) ?? "",
);

const auditFleetSrc = readOrEmpty(join(REPO, "packages/agents/src/runbooks/audit-fleet.ts"));
const agentsTypesSrc = readOrEmpty(join(REPO, "packages/agents/src/types.ts"));
const agentsHarnessSrc = readOrEmpty(join(REPO, "packages/agents/src/harness.ts"));
const mcpReadsSrc = readOrEmpty(join(REPO, "packages/mcp/src/tools/reads.ts"));
const cliRunbookSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/runbook.ts"));

const SENTENCES = [
  "Part of #522.",
  "`llamactl runbook run audit-fleet [--dry-run] [--params <json>]`",
  "The params schema is an empty object that is not strict, so any `--params` object is accepted and its keys are dropped; `audit-fleet` has no params refusal of its own.",
  "Every step records `dryRun: false`, and `--dry-run` changes nothing, because the runbook calls no mutation tool.",
  "The `llamactl.node.ls` step result is `context`, `cluster` and `nodeCount`; `summary.nodes` passes the tool rows through with `name`, `endpoint`, `kind`, `hasCloud` and `hasProvider`.",
  "`context` and `cluster` are `null` when the current context or its cluster is not found.",
  "`llamactl.server.status` requires a non-empty `workload` argument, but the runbook calls it with no arguments.",
  "The MCP input check refuses the call, and the error text is not JSON, so the step result and `summary.serverStatus` are `{ error }` with `tool returned non-JSON: MCP error -32602: Input validation error: Invalid arguments for tool llamactl.server.status: <issues>`.",
  "`ok` stays true and the exit code stays 0.",
  "Only the `llamactl.server.status` step is caught; a throw in any other step makes `runRunbook` return `ok: false` with an empty `steps` array.",
  "A row counts as installed and benched only when it is installed, `tuned` is set and `Number.parseFloat` of its `gen_tps` is above 0; `genTps` is the recorded string, unchanged.",
  'So a `gen_tps` of "0", a missing one or a non-numeric one is excluded.',
  'A value with a leading number, such as "12.5 t/s", is kept because `parseFloat` reads the prefix.',
] as const;

describe("#522 the audit-fleet runbook params, steps and output", () => {
  test("D1: section placement is between the catalog.list and reading-flag sections", () => {
    const heading = doc.indexOf(
      "\n### Running the audit-fleet runbook: params, steps and output\n",
    );
    const prev = doc.indexOf("\n### Qualification flag in the MCP catalog.list tool\n");
    const next = doc.indexOf("\n### Reading the qualification flag in the audit-fleet runbook\n");

    expect(heading, "section heading").toBeGreaterThanOrEqual(0);
    expect(prev, "catalog.list heading").toBeGreaterThanOrEqual(0);
    expect(next, "reading-flag heading").toBeGreaterThanOrEqual(0);
    expect(prev, "catalog.list heading before section").toBeLessThan(heading);
    expect(heading, "section before reading-flag section").toBeLessThan(next);
  });

  test("D2: exact operator-facing sentences are documented", () => {
    for (const sentence of SENTENCES) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("D3: quoted strings remain wired in source", () => {
    for (const needle of [
      "const ParamsSchema = z.object({}).default({});",
      'name: "llamactl.server.status", arguments: {} }',
      "serverStatus = { error: (err as Error).message };",
      "nodeCount: nodes.nodes.length,",
      'Number.parseFloat(r.tuned.gen_tps ?? "0") > 0',
      'genTps: r.tuned?.gen_tps ?? "0",',
    ]) {
      expect(auditFleetSrc, needle).toContain(needle);
    }
    for (const needle of ["throw new Error(`tool returned non-JSON: ${text}`);"]) {
      expect(agentsTypesSrc, needle).toContain(needle);
    }
    for (const needle of ["steps: [],", "return await runbook.execute(ctx, params);"]) {
      expect(agentsHarnessSrc, needle).toContain(needle);
    }
    for (const needle of [
      'workload: z.string().min(1).describe("Name of the ModelRun workload to inspect."),',
      "context: ctx?.name ?? null,",
      "cluster: cluster?.name ?? null,",
      "hasCloud: !!n.cloud,",
      "hasProvider: !!n.provider,",
    ]) {
      expect(mcpReadsSrc, needle).toContain(needle);
    }
    for (const needle of ["return result.ok ? 0 : 1;"]) {
      expect(cliRunbookSrc, needle).toContain(needle);
    }
  });

  test("D4: cited repository paths are exact and exist", () => {
    const expected = [
      "packages/agents/src/runbooks/audit-fleet.ts",
      "packages/agents/src/types.ts",
      "packages/agents/src/harness.ts",
      "packages/mcp/src/tools/reads.ts",
      "packages/cli/src/commands/runbook.ts",
    ];
    const cited = [...section.matchAll(/`(packages\/[^`]+?\.ts)`/g)].map((match) => match[1] ?? "");

    for (const path of expected) {
      expect(cited, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
    for (const path of cited) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
