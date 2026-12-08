import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { env as envMod, workloadRuntime } from "@llamactl/core";
import {
  nodeRunKnobScopeWarnings,
  noderunSchema,
  noderunStore,
  opsChatStopRefusal,
  router,
} from "@llamactl/remote";
import { appendAudit, toTextContent } from "@novaproto/mcp-shared";
import { z } from "zod";

import { SERVER_SLUG } from "./shared.js";

type CompositeKnobScopeWorkload = { node: string; enabled: boolean; gateway: boolean };

// Part of #519: an unreadable NodeRun store must never turn a preview into an
// error, so the read degrades to "no warnings" rather than throwing.
function readableNodeRuns(): ReturnType<typeof noderunStore.listNodeRuns> {
  try {
    return noderunStore.listNodeRuns();
  } catch {
    return [];
  }
}

function knobScopeNodes(workloads: readonly CompositeKnobScopeWorkload[]): Set<string> {
  const nodes = new Set<string>();
  for (const workload of workloads) {
    if (!workload.enabled || workload.gateway || workload.node === "auto") continue;
    nodes.add(workload.node);
  }
  return nodes;
}

// Part of #519: advisory projection over the MCP server's local NodeRun store.
// Only workloads that would actually be applied against a known node count as
// scopes: enabled, not a gateway registration, and not `auto` (an auto
// workload's node is unknown until placement). Each scope node goes through
// nodeRunKnobScopeWarnings, one NodeRun at a time so a NodeRun matched by two
// nodes is listed once (deduped by metadata.name), then ordered by
// metadata.name with code-unit comparison, as nodeRunKnobScopeWarnings does.
function compositeKnobScopeWarnings(spec: {
  workloads: readonly CompositeKnobScopeWorkload[];
}): string[] {
  const nodes = knobScopeNodes(spec.workloads);
  if (nodes.size === 0) return [];
  const runs = readableNodeRuns();
  const byName = new Map<string, string>();
  for (const node of nodes) {
    for (const run of runs) {
      if (byName.has(run.metadata.name)) continue;
      const [warning] = nodeRunKnobScopeWarnings(node, [run]);
      if (warning !== undefined) byName.set(run.metadata.name, warning);
    }
  }
  return [...byName].sort(([a], [b]) => compareStrings(a, b)).map(([, warning]) => warning);
}

// Part of #519: same selection as the CLI's compositeNodeRunKnobWarnings
// (packages/cli/src/commands/composite.ts): the NodeRun compositeApply charges
// through nodeRunBudgetGiB is the one named after the workload node. Advisory
// only, and an unreadable store degrades to "no warnings".
function compositeInertKnobWarnings(spec: {
  workloads: readonly CompositeKnobScopeWorkload[];
}): string[] {
  const nodes = knobScopeNodes(spec.workloads);
  if (nodes.size === 0) return [];
  const runs = readableNodeRuns();
  const byName = new Map<string, string>();
  for (const run of runs) {
    if (!nodes.has(run.metadata.name)) continue;
    if (byName.has(run.metadata.name)) continue;
    const [warning] = noderunSchema.nodeRunInertKnobWarnings(run);
    if (warning !== undefined) byName.set(run.metadata.name, warning);
  }
  return [...byName].sort(([a], [b]) => compareStrings(a, b)).map(([, warning]) => warning);
}

// Part of #518: catalog qualification stages (with qualification pin/applied
// overrides) for the manifest's rel targets, in manifest order.
function flagWorkloadQualificationStages(
  workloads: readonly { node: string; target: { kind: string; value: string } }[],
  stages: Map<string, string>,
): { name: string; rel: string; qualificationStage: "experimental" | "degraded" }[] {
  const flagged: {
    name: string;
    rel: string;
    qualificationStage: "experimental" | "degraded";
  }[] = [];
  for (const w of workloads) {
    if (w.target.kind !== "rel") continue;
    const stage = stages.get(w.target.value);
    if (stage !== "experimental" && stage !== "degraded") continue;
    // The composite workload ref name mirrors workloadRefName
    // (packages/remote/src/composite/schema.ts), which returns w.node.
    flagged.push({ name: w.node, rel: w.target.value, qualificationStage: stage });
  }
  return flagged;
}

function compositeWorkloadQualificationStages(
  workloads: readonly { node: string; target: { kind: string; value: string } }[],
): { name: string; rel: string; qualificationStage: "experimental" | "degraded" }[] {
  if (!workloads.some((w) => w.target.kind === "rel")) return [];
  return flagWorkloadQualificationStages(
    workloads,
    workloadRuntime.catalogQualificationStages(envMod.resolveEnv()),
  );
}

// Part of #518: best-effort, advisory re-read of the stored manifest for the
// destroy dry run; any read/parse failure yields no flags rather than an error.
async function compositeDestroyDryRunQualificationStages(
  name: string,
): Promise<ReturnType<typeof compositeWorkloadQualificationStages>> {
  try {
    const manifest = await router.createCaller({}).compositeGet({ name });
    if (manifest === null) return [];
    return compositeWorkloadQualificationStages(manifest.spec.workloads);
  } catch {
    return [];
  }
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function registerCompositeTools(server: McpServer): void {
  server.registerTool(
    "llamactl.composite.apply",
    {
      title: "Apply a Composite manifest",
      description:
        "Apply a multi-component Composite manifest (services + workloads + ragNodes + gateways, ordered by an explicit dependency DAG). `dryRun: true` returns the topological order + implied edges without spawning anything. Wet-run drives the Docker runtime backend, rolls back on failure when `onFailure: rollback`. For each enabled, non-gateway workload whose spec.node is not auto, the `dryRun: true` result also carries a top-level `knobScopeWarnings` list: the `nodeRunKnobScopeMismatch` text for each mis-scoped NodeRun in the local NodeRun store named that node or with spec.node equal to it, once per NodeRun, sorted by `metadata.name`; it is omitted when there are none or the store cannot be read, the order and impliedEdges preview is unchanged, the wet run carries no such field, and nothing is refused. The `dryRun: true` result also carries a top-level `inertKnobWarnings` list, after any `knobScopeWarnings`, for the same workload nodes: the `nodeRunInertKnobWarnings` text for each NodeRun in the local store whose `metadata.name` equals that node and that sets spec.budget.memoryGiB next to spec.residency.safetyMarginRatio, sorted by `metadata.name`; it is omitted when there is none or the store cannot be read, and the wet run carries no such field. For each workload whose target is a rel (not an alias) at routing stage experimental or degraded (catalog stage with qualification pin/applied overrides, #518), the `dryRun: true` result also carries a top-level `workloadQualificationStages` list of `{ name, rel, qualificationStage }` in manifest order, where name is the workload's node. It is omitted when no workload is flagged, and the wet run carries no such field. An experimental rel is served only on an exact model pin and a degraded one is ranked behind healthy routes. The list is a signal only and never changes routing or what the wet apply does.",
      inputSchema: {
        manifestYaml: z.string().min(1).describe("Raw YAML body of the Composite manifest."),
        dryRun: z.boolean().default(false),
      },
    },
    async (input) => {
      const caller = router.createCaller({});
      const result = await caller.compositeApply(input);
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.composite.apply",
        input: { dryRun: input.dryRun, manifestBytes: input.manifestYaml.length },
        dryRun: input.dryRun,
        result:
          "dryRun" in result && result.dryRun
            ? { dryRun: true, orderCount: result.order.length }
            : { ok: (result as { ok: boolean }).ok },
      });
      // Part of #519: the dry run is where an operator reviews the whole stack,
      // so it reports mis-scoped NodeRun knobs for the nodes it names. Advisory
      // only: the preview itself, and the wet run, are unchanged.
      if ("dryRun" in result && result.dryRun) {
        const warnings = compositeKnobScopeWarnings(result.manifest.spec);
        const inert = compositeInertKnobWarnings(result.manifest.spec);
        const flags = compositeWorkloadQualificationStages(result.manifest.spec.workloads);
        return toTextContent({
          ...result,
          ...(warnings.length > 0 ? { knobScopeWarnings: warnings } : {}),
          ...(inert.length > 0 ? { inertKnobWarnings: inert } : {}),
          ...(flags.length > 0 ? { workloadQualificationStages: flags } : {}),
        });
      }
      return toTextContent(result);
    },
  );

  registerCompositeDestroy(server);

  server.registerTool(
    "llamactl.composite.list",
    {
      title: "List Composites",
      description:
        "Enumerate every Composite manifest stored under ~/.llamactl/composites/. Read-only. For each composite, workloads whose target is a rel (not an alias) at routing stage experimental or degraded (catalog stage with qualification pin/applied overrides, #518) are listed in a per-composite `workloadQualificationStages` list of `{ name, rel, qualificationStage }` in manifest order, where name is the workload's node, the same shape as composite.get. The list is omitted for a composite with nothing flagged. An experimental rel is served only on an exact model pin and a degraded one is ranked behind healthy routes. The list is a signal only and never changes routing or the stored manifests.",
      inputSchema: {},
    },
    async () => {
      const caller = router.createCaller({});
      const result = await caller.compositeList();
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.composite.list",
        input: {},
        dryRun: false,
        result: { count: result.length },
      });
      // Part of #518: advisory qualification flags over every stored
      // manifest; unflagged composites serialise byte-identically. Resolving
      // the stages once keeps the list cheap, and any failure degrades to the
      // unflagged list rather than an error.
      if (!result.some((c) => c.spec.workloads.some((w) => w.target.kind === "rel"))) {
        return toTextContent({ count: result.length, composites: result });
      }
      let mapped = result;
      try {
        const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
        mapped = result.map((c) => {
          const flags = flagWorkloadQualificationStages(c.spec.workloads, stages);
          return flags.length > 0 ? { ...c, workloadQualificationStages: flags } : c;
        });
      } catch {
        mapped = result;
      }
      return toTextContent({ count: result.length, composites: mapped });
    },
  );

  server.registerTool(
    "llamactl.composite.get",
    {
      title: "Get one Composite",
      description:
        "Return a single Composite manifest (spec + last-known status) by name, or null when absent. Read-only. For each workload whose target is a rel (not an alias) at routing stage experimental or degraded (catalog stage with qualification pin/applied overrides, #518), the result also carries a top-level `workloadQualificationStages` list of `{ name, rel, qualificationStage }` in manifest order, where name is the workload's node, the same shape as the composite.apply dry run. It is omitted when no workload is flagged and when the composite is absent. An experimental rel is served only on an exact model pin and a degraded one is ranked behind healthy routes. The list is a signal only and never changes routing or the stored manifest.",
      inputSchema: {
        name: z.string().min(1).describe("metadata.name of the composite."),
      },
    },
    async (input) => {
      const caller = router.createCaller({});
      const result = await caller.compositeGet(input);
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.composite.get",
        input,
        dryRun: false,
        result: { found: result !== null },
      });
      if (result === null) return toTextContent(result);
      // Part of #518: advisory qualification flags over the stored manifest;
      // unflagged manifests serialise byte-identically.
      const flags = compositeWorkloadQualificationStages(result.spec.workloads);
      return toTextContent(
        flags.length > 0 ? { ...result, workloadQualificationStages: flags } : result,
      );
    },
  );
}

function registerCompositeDestroy(server: McpServer): void {
  server.registerTool(
    "llamactl.composite.destroy",
    {
      title: "Destroy a Composite",
      description:
        "Tear down every component of a previously-applied Composite, walking the dependency DAG in reverse. `dryRun: true` returns the teardown order without touching the runtime. Wet-run removes containers + rag-node kubeconfig entries and deletes the on-disk composite YAML unless the node stop fence refuses a workload stop (`LeasesActive`, `DrainInProgress`, `SessionsActive` or `SessionsUnknown`). In that case the YAML is kept with status `Degraded`, and the tool returns `isError` with code `destroy_refused`. A refusal never releases sessions; the overrides are `llamactl residency release-session` and `llamactl residency force-unload`. Destructive. Pass `purgeVolumes: true` for a full reset that also reaps anonymous docker volumes — storage is preserved by default. For each workload whose target is a rel (not an alias) at routing stage experimental or degraded (catalog stage with qualification pin/applied overrides, #518), the `dryRun: true` result also carries a top-level `workloadQualificationStages` list of `{ name, rel, qualificationStage }` in manifest order, where name is the workload's node, the same shape as composite.get and the composite.apply dry run. It is omitted when no workload is flagged, and the wet run carries no such field. The list is a signal only and never changes routing or what the destroy does.",
      inputSchema: {
        name: z.string().min(1).describe("metadata.name of the composite."),
        dryRun: z.boolean().default(false),
        purgeVolumes: z
          .boolean()
          .default(false)
          .describe(
            "Also remove anonymous docker volumes tied to the containers (default: preserve storage). Named volumes + bind mounts are not touched.",
          ),
      },
    },
    async (input) => {
      const caller = router.createCaller({});
      const result = await caller.compositeDestroy(input);
      if (!result.dryRun) {
        const refusal = opsChatStopRefusal(
          "llamactl.composite.destroy",
          { name: input.name },
          result,
        );
        if (refusal !== null) {
          appendAudit({
            server: SERVER_SLUG,
            tool: "llamactl.composite.destroy",
            input,
            dryRun: input.dryRun,
            result: {
              ok: false,
              code: refusal.code,
              manifestPreserved: true,
              errors: result.errors,
              purgedVolumes: result.purgedVolumes,
            },
          });
          return {
            ...toTextContent({
              ...result,
              ok: false,
              code: refusal.code,
              error: refusal.message,
            }),
            isError: true,
          };
        }
      }
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.composite.destroy",
        input,
        dryRun: input.dryRun,
        result:
          "dryRun" in result && result.dryRun
            ? {
                dryRun: true,
                wouldRemoveCount: result.wouldRemove.length,
                wouldPurgeVolumes: result.wouldPurgeVolumes,
              }
            : {
                ok: (result as { ok: boolean }).ok,
                purgedVolumes: (result as { purgedVolumes?: boolean }).purgedVolumes ?? false,
              },
      });
      if (!("dryRun" in result && result.dryRun)) return toTextContent(result);
      const flags = await compositeDestroyDryRunQualificationStages(input.name);
      return toTextContent(
        flags.length > 0 ? { ...result, workloadQualificationStages: flags } : result,
      );
    },
  );
}
