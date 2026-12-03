import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  nodeRunKnobScopeWarnings,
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
        "Apply a multi-component Composite manifest (services + workloads + ragNodes + gateways, ordered by an explicit dependency DAG). `dryRun: true` returns the topological order + implied edges without spawning anything. Wet-run drives the Docker runtime backend, rolls back on failure when `onFailure: rollback`. For each enabled, non-gateway workload whose spec.node is not auto, the `dryRun: true` result also carries a top-level `knobScopeWarnings` list: the `nodeRunKnobScopeMismatch` text for each mis-scoped NodeRun in the local NodeRun store named that node or with spec.node equal to it, once per NodeRun, sorted by `metadata.name`; it is omitted when there are none or the store cannot be read, the order and impliedEdges preview is unchanged, the wet run carries no such field, and nothing is refused.",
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
        return toTextContent({
          ...result,
          ...(warnings.length > 0 ? { knobScopeWarnings: warnings } : {}),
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
        "Enumerate every Composite manifest stored under ~/.llamactl/composites/. Read-only.",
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
      return toTextContent({ count: result.length, composites: result });
    },
  );

  server.registerTool(
    "llamactl.composite.get",
    {
      title: "Get one Composite",
      description:
        "Return a single Composite manifest (spec + last-known status) by name, or null when absent. Read-only.",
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
      return toTextContent(result);
    },
  );
}

function registerCompositeDestroy(server: McpServer): void {
  server.registerTool(
    "llamactl.composite.destroy",
    {
      title: "Destroy a Composite",
      description:
        "Tear down every component of a previously-applied Composite, walking the dependency DAG in reverse. `dryRun: true` returns the teardown order without touching the runtime. Wet-run removes containers + rag-node kubeconfig entries and deletes the on-disk composite YAML unless the node stop fence refuses a workload stop (`LeasesActive`, `DrainInProgress`, `SessionsActive` or `SessionsUnknown`). In that case the YAML is kept with status `Degraded`, and the tool returns `isError` with code `destroy_refused`. A refusal never releases sessions; the overrides are `llamactl residency release-session` and `llamactl residency force-unload`. Destructive. Pass `purgeVolumes: true` for a full reset that also reaps anonymous docker volumes — storage is preserved by default.",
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
      return toTextContent(result);
    },
  );
}
