// Part of #522: cost-snapshot runbook params, steps and output
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(
  sectionBody(/^### Running the cost-snapshot runbook: params, steps and output$/) ?? "",
);

const COST_SNAPSHOT = readOrEmpty(join(REPO, "packages/agents/src/runbooks/cost-snapshot.ts"));
const HARNESS = readOrEmpty(join(REPO, "packages/agents/src/harness.ts"));
const TYPES = readOrEmpty(join(REPO, "packages/agents/src/types.ts"));
const SEVERITY = readOrEmpty(join(REPO, "packages/agents/src/healer/severity.ts"));
const RUNBOOK_CLI = readOrEmpty(join(REPO, "packages/cli/src/commands/runbook.ts"));

describe("#522 the cost-snapshot runbook params, steps and output", () => {
  test("(1) section placement", () => {
    const heading = "\n### Running the cost-snapshot runbook: params, steps and output\n";
    const previous = "\n### Reading `llamactl recommendations` output\n";
    const next = "\n### Running the promote-fastest-vision-model runbook\n";

    expect(doc.split(heading).length - 1).toBe(1);
    const at = doc.indexOf(heading);
    expect(at).toBeGreaterThan(doc.indexOf(previous));
    // The section says "the next section", so it must sit immediately before it.
    expect(doc.slice(at + heading.length).indexOf("\n### ")).toBe(
      doc.slice(at + heading.length).indexOf(next),
    );
  });

  test("(2) exact sentences", () => {
    const sentences = [
      "Part of #522.",
      "`llamactl runbook run cost-snapshot [--dry-run] [--params <json>]`",
      "It is the only runbook whose tool is not a `llamactl.*` tool: `runRunbook` (`packages/agents/src/harness.ts`) mounts both `@llamactl/mcp` and `@novaproto/mcp` in-process for every run and sends a tool whose name starts with `nova.` to the Nova server.",
      "The schema has two keys: `days`, an integer from 1 to 90 that defaults to 7, and `topN`, an integer from 1 to 20 that defaults to 5.",
      'A value outside those bounds, a fraction or a non-number such as `"7"` is refused before any tool is mounted, with `runbook: runbook cost-snapshot: invalid params — <issues>` on stderr and exit 1.',
      "The schema is not strict, so unknown keys are dropped: a misspelled `--params '{\"day\":30}'` runs the default 7-day window.",
      "Only `days` reaches the tool: the call's arguments are `{ days }`, and `topN` is applied afterwards by the runbook, which keeps the first `topN` rows of the tool's `byProvider` and `byModel` arrays in the order the tool returned them. The runbook does not sort or re-rank them.",
      "The step records `dryRun: false`, and `--dry-run` changes nothing, because the runbook calls no mutation tool.",
      "The one step result is `filesScanned`, `totalRequests` and `totalTokens`.",
      "`cost-snapshot: <totalRequests> requests / <totalTokens> tokens across <filesScanned> file(s) in window <windowSince> → <windowUntil>`",
      "`summary` carries eight keys: `windowSince`, `windowUntil`, `filesScanned`, `malformedLines`, `totalRequests`, `totalTokens`, `topProviders` and `topModels`.",
      "A tool reply that is not JSON fails the run with `tool returned non-JSON: <text>` as `error` (`parseToolJson`, `packages/agents/src/types.ts`); a JSON reply without the `byProvider` or `byModel` array also fails it, with the runtime's TypeError message.",
      "In both cases `runRunbook` returns `ok: false` with an empty `steps` array, no log line is written, and the command prints the result and exits 1.",
      "`RUNBOOK_TIERS` in `packages/agents/src/healer/severity.ts` gives `cost-snapshot` tier 1, the read-only tier, the same as `audit-fleet`.",
    ];
    for (const s of sentences) {
      expect(section, s.slice(0, 100)).toContain(s);
    }
  });

  test("(3) source needles", () => {
    const needles: [string, readonly string[]][] = [
      [
        COST_SNAPSHOT,
        [
          "days: z.number().int().positive().max(90).default(7),",
          "topN: z.number().int().positive().max(20).default(5),",
          "arguments: { days: params.days },",
          "const topProviders = snap.byProvider.slice(0, params.topN);",
          "const topModels = snap.byModel.slice(0, params.topN);",
          "dryRun: false,",
          "`cost-snapshot: ${String(snap.totalRequests)} requests / ${String(snap.totalTokens)} tokens `",
          "`across ${String(snap.filesScanned)} file(s) in window `",
          "`${snap.windowSince} → ${snap.windowUntil}`",
          '"Read-only spend snapshot — aggregates ~/.llamactl/usage/*.jsonl over the last N days via nova.ops.cost.snapshot. Reports top spenders by provider + model. No mutations."',
        ],
      ],
      [
        HARNESS,
        [
          'const target = input.name.startsWith("nova.") ? nova.client : llamactl.client;',
          "throw new Error(`runbook ${name}: invalid params — ${parsed.error.message}`);",
          "steps: [],",
        ],
      ],
      [TYPES, ["throw new Error(`tool returned non-JSON: ${text}`);"]],
      [SEVERITY, ['"cost-snapshot": 1,']],
      [RUNBOOK_CLI, ["return result.ok ? 0 : 1;", "runbook: ${(err as Error).message}"]],
    ];
    for (const [src, list] of needles) {
      for (const needle of list) {
        expect(src, needle).toContain(needle);
      }
    }
  });

  test("(4) cited paths exist", () => {
    const cited = [...section.matchAll(/`(packages\/[^`]+?\.ts)`/g)].map((m) => m[1] ?? "");
    const expected = [
      "packages/cli/src/commands/runbook.ts",
      "packages/agents/src/runbooks/cost-snapshot.ts",
      "packages/agents/src/harness.ts",
      "packages/agents/src/types.ts",
      "packages/agents/src/healer/severity.ts",
      "packages/agents/test/cost-snapshot.test.ts",
      "packages/agents/test/runbook-registry-harness.test.ts",
      "packages/core/test/docs/dynamic-fleet-models/522-cost-snapshot-runbook-params-steps-output.test.ts",
    ];
    for (const p of expected) {
      expect(cited).toContain(p);
    }
    for (const p of cited) {
      expect(existsSync(join(REPO, p)), p).toBe(true);
    }
  });
});
