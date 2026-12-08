// Part of #522: drain-node runbook params, steps and output
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(sectionBody(/^### Running the drain-node runbook$/) ?? "");
const DRAIN = readOrEmpty(join(REPO, "packages/agents/src/runbooks/drain-node.ts"));
const HARNESS = readOrEmpty(join(REPO, "packages/agents/src/harness.ts"));
const TYPES = readOrEmpty(join(REPO, "packages/agents/src/types.ts"));
const REGISTRY = readOrEmpty(join(REPO, "packages/agents/src/runbooks/index.ts"));
const READS = readOrEmpty(join(REPO, "packages/mcp/src/tools/reads.ts"));
const MUT = readOrEmpty(join(REPO, "packages/mcp/src/tools/mutations.ts"));
const STORE = readOrEmpty(join(REPO, "packages/remote/src/workload/store.ts"));
const RUNBOOK_CLI = readOrEmpty(join(REPO, "packages/cli/src/commands/runbook.ts"));

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
  }
}

describe("#522 drain-node runbook params, steps and output", () => {
  test("(1) section placement", () => {
    const heading = "### Running the drain-node runbook";
    const previous = "### Running the promote-fastest-vision-model runbook";
    const next = "### Reading the qualification flag in bench show, history and compare";

    expect(doc.split(heading).length - 1).toBe(1);
    const at = doc.indexOf(heading);
    expect(at).toBeGreaterThan(doc.indexOf(previous));
    expect(at).toBeLessThan(doc.indexOf(next));
  });

  test("(2) params", () => {
    expect(DRAIN).toContain("node: z.string().min(1)");
    expect(DRAIN).toContain("keepNode: z.boolean().default(false)");
    expect(DRAIN).toContain('name: "drain-node"');
    expect(DRAIN).not.toContain(".strict()");
    expect(REGISTRY).toContain("[drainNode.name]");
    expect(HARNESS).toContain("invalid params — ${parsed.error.message}");

    const runRunbookBody = enclosingBody(HARNESS, "export async function runRunbook<");
    const safeParseAt = runRunbookBody.indexOf("safeParse");
    const mountAt = runRunbookBody.indexOf("defaultToolClient()");
    expect(safeParseAt).toBeGreaterThanOrEqual(0);
    expect(safeParseAt).toBeLessThan(mountAt);

    expectDocNeedles([
      '`llamactl runbook run drain-node --params \'{"node":"<node>"}\'`',
      "`runbook: runbook drain-node: invalid params — <issues>`",
      "`keepNode`",
      "defaults to `false`",
      "unknown keys in `--params` are dropped",
      '`--params \'{"node":"<node>","keep_node":true}\'`',
    ]);
  });

  test("(3) steps in order", () => {
    expect(DRAIN).toContain('name: "llamactl.workload.list"');
    expect(DRAIN).toContain('name: "llamactl.workload.delete"');
    expect(DRAIN).toContain('name: "llamactl.node.remove"');
    expect(DRAIN).toContain("arguments: { name: w.name, dryRun: ctx.dryRun }");
    expect(DRAIN).toContain("arguments: { name: params.node, dryRun: ctx.dryRun }");
    expect(DRAIN).toContain("workloads.workloads.filter((w) => w.node === params.node)");
    expect(DRAIN).toContain("result: { total: workloads.count, matching: matching.length }");
    expect(DRAIN).toContain("if (!params.keepNode) {");
    expect(DRAIN).toContain("dryRun: false");
    expect(READS).toContain('kind: "ModelHost" as const');
    expect(READS).toContain("node: h.spec.node");

    expectDocNeedles([
      "`llamactl.workload.list`",
      "`{ total, matching }`",
      "`dryRun: false` even under `--dry-run`",
      "one `llamactl.workload.delete` step per matching row, in list order",
      "ModelRun and ModelHost rows",
      "matched exactly against `spec.node`",
      "no delete step",
      "`llamactl.node.remove`",
      "skipped when `keepNode` is true",
    ]);
  });

  test("(4) tool payloads", () => {
    expect(MUT).toContain("return toTextContent({ ok: true, removed, manifest });");
    expect(MUT).toContain("return toTextContent({ ok: true, removed: false, node: null });");
    expect(MUT).toContain("return toTextContent({ ok: true, removed: true, node: match });");
    expect(MUT).toContain("`no node named ${name} in the current cluster`");
    expect(MUT).toContain("would remove manifest ${name}");
    expect(STORE).toContain("export function deleteWorkload(");

    expectDocNeedles([
      "`{ ok: true, removed, manifest }`",
      "`removed: false`",
      "`no node named <node> in the current cluster`",
      "`found`",
      "`qualificationStage`",
      "`appendAudit`",
    ]);
  });

  test("(5) summary, log and failures", () => {
    expect(DRAIN).toContain("nodeRemoved: !params.keepNode");
    expect(DRAIN).toContain("drainedWorkloads: matching.map((w) => w.name)");
    expect(DRAIN).toContain(
      "`drain-node: removed ${String(matching.length)} manifest(s) on ${params.node}`",
    );
    expect(DRAIN).toContain('" (node kept)"');
    expect(DRAIN).toContain('" + node"');
    expect(TYPES).toContain("tool returned non-JSON: ${text}");
    expect(enclosingBody(HARNESS, "export async function runRunbook<")).toContain("steps: [],");

    expectDocNeedles([
      "`summary`",
      "`node`, `drainedWorkloads` and `nodeRemoved`",
      "`nodeRemoved` is `!keepNode`",
      "even under `--dry-run`",
      "`drain-node: removed <n> manifest(s) on <node> + node`",
      "` (node kept)`",
      "never checks a delete or remove payload",
      "the `steps` array is empty",
      "manifests deleted before the throw stay deleted",
      "`llamactl server stop --node <node>`",
    ]);
  });

  test("(6) cited paths pinned", () => {
    const paths = [
      "packages/agents/src/runbooks/drain-node.ts",
      "packages/agents/src/harness.ts",
      "packages/agents/src/types.ts",
      "packages/agents/src/runbooks/index.ts",
      "packages/mcp/src/tools/reads.ts",
      "packages/mcp/src/tools/mutations.ts",
      "packages/remote/src/workload/store.ts",
      "packages/cli/src/commands/runbook.ts",
      "packages/agents/test/drain-node.test.ts",
      "packages/agents/test/runbook-drain-onboard-steps.test.ts",
    ];

    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
    expect(RUNBOOK_CLI).not.toBe("");
    expectDocNeedles(paths.map((path) => `\`${path}\``));
  });
});
