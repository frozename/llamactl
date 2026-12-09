// Part of #522: onboard-new-gpu-node runbook params, steps and output
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RAW = sectionBody(/^### Running the onboard-new-gpu-node runbook$/);
const S = flat(RAW ?? "");

const ONBOARD = readOrEmpty(join(REPO, "packages/agents/src/runbooks/onboard-new-gpu-node.ts"));
const HARNESS = readOrEmpty(join(REPO, "packages/agents/src/harness.ts"));
const TYPES = readOrEmpty(join(REPO, "packages/agents/src/types.ts"));
const REGISTRY = readOrEmpty(join(REPO, "packages/agents/src/runbooks/index.ts"));
const RUNBOOK_CLI = readOrEmpty(join(REPO, "packages/cli/src/commands/runbook.ts"));
const NODE_CLI = readOrEmpty(join(REPO, "packages/cli/src/commands/node.ts"));
const MUT = readOrEmpty(join(REPO, "packages/mcp/src/tools/mutations.ts"));
const READS = readOrEmpty(join(REPO, "packages/mcp/src/tools/reads.ts"));
const EMBER = readOrEmpty(join(REPO, "packages/mcp/src/tools/embersynth.ts"));
const AGENTCFG = readOrEmpty(join(REPO, "packages/core/src/config/agent-config.ts"));
const KUBECFG = readOrEmpty(join(REPO, "packages/core/src/config/kubeconfig.ts"));

const NODE_ADD = enclosingBody(MUT, "function registerNodeAdd(server: McpServer): void {");

const CITED = [
  "packages/agents/src/harness.ts",
  "packages/agents/src/runbooks/index.ts",
  "packages/agents/src/runbooks/onboard-new-gpu-node.ts",
  "packages/agents/src/types.ts",
  "packages/agents/test/onboard-new-gpu-node.test.ts",
  "packages/agents/test/runbook-drain-onboard-steps.test.ts",
  "packages/cli/src/commands/node.ts",
  "packages/cli/src/commands/runbook.ts",
  "packages/core/src/config/agent-config.ts",
  "packages/core/src/config/kubeconfig.ts",
  "packages/core/test/docs/dynamic-fleet-models/522-onboard-new-gpu-node-runbook-params-steps-output.test.ts",
  "packages/mcp/src/tools/embersynth.ts",
  "packages/mcp/src/tools/mutations.ts",
  "packages/mcp/src/tools/reads.ts",
].sort();

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
  }
}

describe("#522 onboard-new-gpu-node runbook params, steps and output", () => {
  test("(1) section placement", () => {
    const heading = "### Running the onboard-new-gpu-node runbook";
    const previous = "### Reading the qualification flag in the audit-fleet runbook";
    const next = "### Qualification flags in the Ops Chat catalog.list and workload.list tools";

    expect(doc.split(heading).length - 1).toBe(1);
    const at = doc.indexOf(heading);
    expect(at).toBeGreaterThan(doc.indexOf(previous));
    expect(at).toBeLessThan(doc.indexOf(next));
    expect(S.trimStart().startsWith("Part of #522.")).toBe(true);
  });

  test("(2) command, params and harness refusals", () => {
    expect(RAW, "missing section").toBeDefined();

    expectDocNeedles([
      '`llamactl runbook run onboard-new-gpu-node --params \'{"name":"<node>","bootstrap":"<blob>"}\'`',
      "`packages/agents/src/runbooks/onboard-new-gpu-node.ts`",
      "`packages/agents/src/harness.ts`",
      "`packages/cli/src/commands/runbook.ts`",
      "`packages/agents/src/runbooks/index.ts`",
      "`runbook: runbook onboard-new-gpu-node: invalid params — <issues>`",
      "unknown keys in `--params` are dropped",
      "`llamactl agent init`",
    ]);

    expect(ONBOARD).toContain('name: "onboard-new-gpu-node"');
    expect(ONBOARD).toContain("const ParamsSchema = z.object({");
    expect(ONBOARD).toContain("name: z.string().min(1)");
    expect(ONBOARD).toContain("emitted by `llamactl agent init`");
    expect(ONBOARD).not.toContain(".strict()");

    expect(HARNESS).toContain("`runbook ${name}: invalid params — ${parsed.error.message}`");

    expect(RUNBOOK_CLI).toContain("process.stderr.write(`runbook: ${(err as Error).message}\\n`);");
    expect(RUNBOOK_CLI).toContain("return result.ok ? 0 : 1;");

    expect(REGISTRY).toContain("[onboardNewGpuNode.name]");
  });

  test("(3) step 1 preview", () => {
    expect(RAW, "missing section").toBeDefined();

    expectDocNeedles([
      "with `dryRun: true`, with or without `--dry-run`",
      "`decodeBootstrap`",
      "`packages/core/src/config/agent-config.ts`",
      "base64url",
      "`url`, `fingerprint`, `token` and `certificate`",
      "`invalid bootstrap blob: <message>`",
      "`bootstrap blob rejected: invalid bootstrap blob: <message>`",
      "even under `--dry-run`",
      "`would add node <name> pointing at <url>`",
      "The preview does not read the kubeconfig",
    ]);

    expect(ONBOARD).toContain(
      "arguments: { name: params.name, bootstrap: params.bootstrap, dryRun: true }",
    );
    expect(ONBOARD).toContain("`bootstrap blob rejected: ${preview.error}`");

    expect(NODE_ADD).toContain("error: `invalid bootstrap blob: ${(err as Error).message}`");
    expect(NODE_ADD).toContain("message: `would add node ${name} pointing at ${decoded.url}`");

    expect(AGENTCFG).toContain('Buffer.from(encoded, "base64url")');
    expect(AGENTCFG).toContain("bootstrap: missing url");
    expect(AGENTCFG).toContain("bootstrap: missing fingerprint");
    expect(AGENTCFG).toContain("bootstrap: missing token");
    expect(AGENTCFG).toContain("bootstrap: missing certificate");
  });

  test("(4) dry-run stop", () => {
    expect(RAW, "missing section").toBeDefined();

    expectDocNeedles([
      "`summary` is `{ dryRun: true, name, preview }`",
      "`onboard-new-gpu-node: dry-run — would add <name> and sync embersynth`",
      "never calls `llamactl.embersynth.sync`",
    ]);

    expect(ONBOARD).toContain(
      "`onboard-new-gpu-node: dry-run — would add ${params.name} and sync embersynth`",
    );
    const dryRunAt = ONBOARD.indexOf("if (ctx.dryRun) {");
    const syncAt = ONBOARD.indexOf('"llamactl.embersynth.sync"');
    expect(dryRunAt).toBeGreaterThanOrEqual(0);
    expect(dryRunAt).toBeLessThan(syncAt);
  });

  test("(5) step 2 wet add", () => {
    expect(RAW, "missing section").toBeDefined();

    expectDocNeedles([
      "`dryRun: false`",
      "`upsertNode`",
      "`packages/core/src/config/kubeconfig.ts`",
      "replaces a node already named `<name>`",
      "current context's user token",
      "`saveConfig`",
      "`mutateConfig`",
      "no lock",
      "`llamactl node add`",
      "`packages/cli/src/commands/node.ts`",
      "`--force`",
      "`no current context in kubeconfig`",
      "`node.add failed`",
      "`packages/mcp/src/tools/mutations.ts`",
    ]);

    expect(NODE_ADD).toContain('error: "no current context in kubeconfig"');
    expect(NODE_ADD).toContain("token: decoded.token");
    expect(NODE_ADD).toContain("kubecfg.upsertNode(cfg, ctx.cluster, entry)");
    expect(NODE_ADD).toContain("kubecfg.saveConfig(cfg);");
    expect(NODE_ADD).toContain("TODO(kubeconfig-rmw): migrate to mutateConfig.");
    expect(NODE_ADD).not.toContain("kubecfg.mutateConfig(");
    expect(NODE_ADD).not.toContain("nodeFacts");

    expect(KUBECFG).toContain("const nodes = c.nodes.filter((n) => n.name !== node.name);");

    expect(NODE_CLI).toContain("--force skips the /v1/models reachability probe.");
    expect(NODE_CLI).toContain("async function probeAddTarget(");

    expect(ONBOARD).toContain('addResult.error ?? "node.add failed"');
  });

  test("(6) steps 3 and 4, summary and log", () => {
    expect(RAW, "missing section").toBeDefined();

    expectDocNeedles([
      "`llamactl.node.ls`",
      "`packages/mcp/src/tools/reads.ts`",
      "`{ confirmed, totalNodes }`",
      "`node <name> not visible in kubeconfig after add`",
      "`llamactl.embersynth.sync`",
      "`packages/mcp/src/tools/embersynth.ts`",
      "no `path`",
      "does not check that payload",
      "`onboard-new-gpu-node: <name> joined cluster <cluster> (<n> total nodes)`",
      "a null cluster has no nodes and fails step 3 first",
      "`{ name, endpoint, cluster, totalNodes }`",
      "`endpoint` is `null`",
    ]);
    expect(S).not.toContain("`?` for a null cluster");

    expect(ONBOARD).toContain("result: { confirmed, totalNodes: nodeList.nodes.length }");
    expect(ONBOARD).toContain("`node ${params.name} not visible in kubeconfig after add`");
    expect(ONBOARD).toContain("arguments: { dryRun: false }");
    expect(ONBOARD).toContain("endpoint: addResult.endpoint ?? null");
    const confirmAt = ONBOARD.indexOf("if (!confirmed) {");
    const joinedAt = ONBOARD.indexOf("joined cluster");
    expect(confirmAt).toBeGreaterThanOrEqual(0);
    expect(confirmAt).toBeLessThan(joinedAt);

    expect(READS).toContain("cluster: cluster?.name ?? null");
    expect(READS).toContain("(cluster?.nodes ?? []).map(");

    expect(EMBER).toContain("const path = input.path ?? embersynth.defaultEmbersynthConfigPath();");
    expect(EMBER).toContain("profiles: next.profiles.length,");
  });

  test("(7) audit, throws and scope", () => {
    expect(RAW, "missing section").toBeDefined();

    expectDocNeedles([
      "`appendAudit`",
      "the no-current-context refusal writes no audit entry",
      "neither does a tool that throws",
      "a successful wet run records two `llamactl.node.add` entries",
      "never the blob",
      "`tool returned non-JSON: <text>`",
      "`packages/agents/src/types.ts`",
      "empty `steps` array",
      "stays in the kubeconfig",
      "`llamactl --node <name> bench preset <rel>`",
    ]);

    expect(NODE_ADD).toContain("input: { name, dryRun },");
    expect(NODE_ADD.split("appendAudit(").length - 1).toBe(3);

    const ctxAt = NODE_ADD.indexOf("if (!ctx) {");
    const refusalAt = NODE_ADD.indexOf('error: "no current context in kubeconfig"');
    expect(ctxAt).toBeGreaterThanOrEqual(0);
    expect(refusalAt).toBeGreaterThan(ctxAt);
    expect(NODE_ADD.slice(ctxAt, refusalAt)).not.toContain("appendAudit(");

    expect(flat(NODE_ADD)).toContain("kubecfg.saveConfig(cfg); appendAudit({");
    expect(flat(EMBER)).toContain(
      'embersynth.saveEmbersynthConfig(next, path); appendAudit({ server: SERVER_SLUG, tool: "llamactl.embersynth.sync", input, dryRun: false,',
    );

    expect(TYPES).toContain("`tool returned non-JSON: ${text}`");
    expect(HARNESS).toContain("steps: [],");
    expect(ONBOARD).toContain("llamactl --node <name> bench preset <rel>");
  });

  test("(8) cited paths", () => {
    expect(RAW, "missing section").toBeDefined();

    const cited = [
      ...new Set(
        [...S.matchAll(/`((?:packages|docs)\/[^`\s]+\.(?:ts|md))`/g)].map(
          (match) => match[1] ?? "",
        ),
      ),
    ].sort();
    expect(cited).toStrictEqual(CITED);

    for (const path of CITED) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
