import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  bench,
  catalog,
  env as envMod,
  nodeFacts as nodeFactsMod,
  presets,
  server as serverMod,
  workloadRuntime,
} from "@llamactl/core";
import { omitUndefined } from "@llamactl/core/object";
import {
  config as kubecfg,
  modelHostStore,
  resolveNodeKind,
  router,
  workloadStore,
} from "@llamactl/remote";
import { toTextContent } from "@novaproto/mcp-shared";
import { z } from "zod";

import { withQualificationStage } from "./shared.js";

export function registerReadTools(server: McpServer): void {
  server.registerTool(
    "llamactl.catalog.list",
    {
      title: "List curated models",
      description:
        "Read the llamactl curated-models catalog on the control plane. Returns one entry per (rel, scope). Rows whose rel's routing stage (catalog stage with qualification pin/applied overrides, #518) is experimental or degraded carry `qualificationStage`: an experimental rel is served only on an exact model pin and a degraded one is served but ranked behind healthy routes. Other rows are returned unchanged.",
      inputSchema: {
        scope: z
          .enum(["all", "builtin", "custom"])
          .default("all")
          .describe("Which catalog tier to include."),
      },
    },
    ({ scope }) => {
      const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
      return toTextContent(
        catalog.listCatalog(scope).map((entry) => withQualificationStage(entry, stages)),
      );
    },
  );

  server.registerTool(
    "llamactl.node.ls",
    {
      title: "List cluster nodes",
      description:
        "Read the kubeconfig (`~/.llamactl/config`) and return every node in the current cluster with its resolved kind (agent | gateway | provider).",
      inputSchema: {},
    },
    () => {
      const cfg = kubecfg.loadConfig();
      const ctx = cfg.contexts.find((c) => c.name === cfg.currentContext);
      const cluster = cfg.clusters.find((c) => c.name === ctx?.cluster);
      const rows = (cluster?.nodes ?? []).map((n) => ({
        name: n.name,
        endpoint: n.endpoint,
        kind: resolveNodeKind(n),
        hasCloud: !!n.cloud,
        hasProvider: !!n.provider,
      }));
      return toTextContent({
        context: ctx?.name ?? null,
        cluster: cluster?.name ?? null,
        nodes: rows,
      });
    },
  );

  server.registerTool(
    "llamactl.bench.compare",
    {
      title: "Bench comparison table",
      description:
        "Return the bench comparison table joining curated catalog, preset tunings, and recorded runs. Filters mirror the `llamactl bench compare` CLI.",
      inputSchema: {
        classFilter: z
          .enum(["all", "reasoning", "multimodal", "general", "custom"])
          .default("all")
          .describe("Model class to include."),
        scopeFilter: z
          .string()
          .default("all")
          .describe("Catalog scope (all | builtin | custom | candidate | …)."),
      },
    },
    ({ classFilter, scopeFilter }) => {
      const resolved = envMod.resolveEnv();
      void resolved;
      return toTextContent(
        bench.benchCompare({
          classFilter,
          scopeFilter,
        }),
      );
    },
  );

  server.registerTool(
    "llamactl.server.status",
    {
      title: "Local llama-server status",
      description:
        'Return the control plane\'s local llama-server state: up/down, running rel, PID, endpoint, and extraArgs. Operators use this alongside workload.list to reconcile "what the manifest wants" against "what is actually serving". When the running rel\'s routing stage (catalog stage with qualification pin/applied overrides, #518) is experimental or degraded, the result also carries `qualificationStage`: an experimental rel is served only on an exact model pin, and a degraded one is served but ranked behind healthy routes. Other results are unchanged.',
      inputSchema: {
        workload: z.string().min(1).describe("Name of the ModelRun workload to inspect."),
      },
    },
    async ({ workload }) => {
      let endpoint;
      try {
        endpoint = workloadStore.loadWorkloadByName(workload).spec.endpoint;
      } catch {
        endpoint = undefined;
      }
      const endpointOverride =
        endpoint === undefined
          ? undefined
          : omitUndefined({ host: endpoint.host, port: endpoint.port });
      const status = await serverMod.serverStatus(
        { name: workload },
        undefined,
        undefined,
        endpointOverride,
      );
      const stage =
        status.rel === null
          ? undefined
          : workloadRuntime.catalogQualificationStages(envMod.resolveEnv()).get(status.rel);
      return toTextContent(
        stage === "experimental" || stage === "degraded"
          ? { ...status, qualificationStage: stage }
          : status,
      );
    },
  );

  server.registerTool(
    "llamactl.workload.list",
    {
      title: "List persisted ModelRun + ModelHost manifests",
      description:
        "Return every ModelRun and ModelHost manifest under ~/.llamactl/workloads/, each tagged with `kind` and its last-recorded status field. ModelHosts (oMLX etc.) are charged against the same node budget as ModelRuns, so they are listed here too. Live runtime phase (per-node server probing) is a CLI-only operation — callers chaining several steps should cross-reference llamactl.server.status for the control plane's node. Rows whose rel's routing stage (catalog stage with qualification pin/applied overrides, #518) is experimental or degraded carry `qualificationStage`: an experimental workload is served only on an exact model pin, a degraded one is served but ranked behind healthy routes, and other rows are unchanged.",
      inputSchema: {},
    },
    () => {
      const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
      const rows = workloadStore.listWorkloads().map((m) => ({
        name: m.metadata.name,
        kind: "ModelRun" as const,
        node: m.spec.node,
        rel: m.spec.target.value,
        gateway: m.spec.gateway,
        restartPolicy: m.spec.restartPolicy,
        status: m.status ?? null,
      }));
      const hostRows = modelHostStore.listModelHosts().map((h) => ({
        name: h.metadata.name,
        kind: "ModelHost" as const,
        node: h.spec.node,
        rel: h.spec.hostedModels[0]?.rel ?? "",
        gateway: false,
        restartPolicy: h.spec.restartPolicy,
        status: null,
      }));
      const workloads = [...rows, ...hostRows]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((row) => withQualificationStage(row, stages));
      return toTextContent({ count: workloads.length, workloads });
    },
  );

  server.registerTool(
    "llamactl.node.facts",
    {
      title: "Local node hardware facts",
      description:
        "Return the control plane's own hardware inventory — profile (mac-mini-16g | balanced | macbook-pro-48g | large-128g | small-16g | standard-48g | large-64g | large-96g), memory bytes, OS/arch, GPU kind, llama.cpp build id, versions. Remote-node facts need the dispatcher; this tool covers the control-plane case.",
      inputSchema: {},
    },
    () => toTextContent(nodeFactsMod.collectNodeFacts()),
  );

  server.registerTool(
    "llamactl.node.budget",
    {
      title: "Node workload budget rollup",
      description:
        "Return the current budget, reserved GiB, and declared workloads for a node. Mirrors the node budget rollup used by `llamactl describe node` and the remote nodeBudget procedure. Read-only. It also reports budgetSource (noderun when NodeRun spec.budget.memoryGiB is set, otherwise computed) and safetyMarginRatio ({ value, defaulted }) as resolved by effectiveResidencyPolicy. A computed budget is the total memory of the process that answers this query x that ratio, which equals the node's own memory only when that node's agent answers. The optional inertKnobWarnings field lists the nodeRunInertKnobWarnings text when the NodeRun selected by metadata.name sets spec.budget.memoryGiB next to spec.residency.safetyMarginRatio (the explicit budget makes the ratio inert); it is omitted when there is none; nothing is refused. The optional knobScopeWarnings field lists the nodeRunKnobScopeMismatch text for each mis-scoped NodeRun named node or with spec.node node, sorted by metadata.name; it is omitted when there is none; nothing is refused. The optional invalidNodeRunWarnings field lists the invalidNodeRunWarning text for each NodeRun file that fails validation and whose metadata.name, spec.node or file name matches node, sorted by file; it is omitted when there is none; nothing is refused.",
      inputSchema: {
        node: z.string().min(1).describe("Name of the node to inspect."),
      },
    },
    async (input) => {
      const caller = router.createCaller({});
      return toTextContent(await caller.nodeBudget({ node: input.node }));
    },
  );

  server.registerTool(
    "llamactl.promotions.list",
    {
      title: "List preset promotions",
      description:
        "Read the current preset-overrides.tsv rows — the active (profile, preset) → rel bindings the control plane will resolve. Rows whose rel's routing stage (catalog stage with qualification pin/applied overrides, #518) is experimental or degraded carry `qualificationStage`: an experimental promotion is inert (resolvePreset skips it) and a degraded one is still served but demoted. Other rows are unchanged.",
      inputSchema: {},
    },
    () => {
      const resolved = envMod.resolveEnv();
      const rows = presets.readPresetOverrides(resolved.LOCAL_AI_PRESET_OVERRIDES_FILE);
      return toTextContent(
        presets.flagPromotionStages(rows, workloadRuntime.catalogQualificationStages(resolved)),
      );
    },
  );
}
