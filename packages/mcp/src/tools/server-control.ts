import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { env as envMod, workloadRuntime } from "@llamactl/core";
import { opsChatStopRefusal, router, workloadStore } from "@llamactl/remote";
import { appendAudit, toTextContent } from "@novaproto/mcp-shared";
import { z } from "zod";

import { SERVER_SLUG } from "./shared.js";

/**
 * Imperative runtime control over MCP. The MCP surface previously exposed
 * only llamactl.server.status (read), so an agent could observe a wedged
 * server or a drifted fleet but could not stop the server or trigger a
 * reconcile — the self-healing-from-anywhere story stopped at observation.
 * server.start is intentionally NOT mirrored here: it is a streaming
 * subscription (boot/download progress) rather than a call/response, and
 * declarative bring-up is already covered by llamactl.workload.apply.
 */
export function registerServerControlTools(server: McpServer): void {
  registerServerStop(server);
  registerReconcilerKick(server);
}

function registerServerStop(server: McpServer): void {
  server.registerTool(
    "llamactl.server.stop",
    {
      title: "Stop a workload's llama-server",
      description:
        "Stop the running llama-server for a workload on the control plane's node. Reversible — restart via llamactl.workload.apply or `llamactl server start`. Does NOT delete the manifest. `dryRun: true` reports the target without stopping. The node stop fence refuses a stop while leases are held or sessions are bound (`LeasesActive`, `DrainInProgress`, `SessionsActive`, `SessionsUnknown`): that comes back as a tool error (`isError`) with code `stop_refused`, and nothing was stopped. A refusal never releases sessions; the overrides are `llamactl residency release-session` and `llamactl residency force-unload`. When the named workload's manifest rel (a ModelHost's first hosted rel) has routing stage (catalog stage with qualification pin/applied overrides, #518) experimental or degraded, the `dryRun` result also carries `qualificationStage`: an experimental rel is served only on an exact model pin, and a degraded one is served but ranked behind healthy routes. Other results, and the wet stop, are unchanged.",
      inputSchema: {
        workload: z.string().min(1).describe("metadata.name of the workload whose server to stop."),
        graceSeconds: z
          .number()
          .int()
          .positive()
          .max(60)
          .optional()
          .describe("Graceful shutdown window before SIGKILL."),
        dryRun: z.boolean().default(false),
      },
    },
    async (input) => {
      const { workload, graceSeconds, dryRun } = input;
      if (dryRun) {
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.server.stop",
          input: { dryRun, workload },
          dryRun: true,
        });
        const result = {
          dryRun: true,
          wouldStop: { workload, graceSeconds: graceSeconds ?? null },
        };
        const stage = stopDryRunStage(workload);
        return toTextContent(
          stage === undefined ? result : { ...result, qualificationStage: stage },
        );
      }
      const caller = router.createCaller({});
      const result = await caller.serverStop(
        graceSeconds === undefined ? { workload } : { workload, graceSeconds },
      );
      const refusal = opsChatStopRefusal("llamactl.server.stop", { workload }, result);
      if (refusal !== null) {
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.server.stop",
          input: { dryRun, workload },
          dryRun: false,
          result: { ok: false, code: refusal.code, refused: result.refused },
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
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.server.stop",
        input: { dryRun, workload },
        dryRun: false,
        result,
      });
      return toTextContent(result);
    },
  );
}

// Part of #518: the workload manifest rel's routing stage is a signal only;
// it never changes the stop.
function stopDryRunStage(workload: string): "experimental" | "degraded" | undefined {
  try {
    const match = workloadStore
      .listAnyWorkloadsForAdmission()
      .find((m) => m.metadata.name === workload);
    if (match === undefined) {
      return undefined;
    }
    const stage = workloadRuntime
      .catalogQualificationStages(envMod.resolveEnv())
      .get(match.spec.target.value);
    return stage === "experimental" || stage === "degraded" ? stage : undefined;
  } catch {
    return undefined;
  }
}

function registerReconcilerKick(server: McpServer): void {
  server.registerTool(
    "llamactl.reconciler.kick",
    {
      title: "Trigger one reconcile pass",
      description:
        "Run a single reconcile pass immediately: converge every enabled workload manifest against live server state on its node, starting anything missing. Returns the reconcile-loop status. `dryRun: true` reports intent without reconciling.",
      inputSchema: {
        dryRun: z.boolean().default(false),
      },
    },
    async (input) => {
      const { dryRun } = input;
      if (dryRun) {
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.reconciler.kick",
          input: { dryRun },
          dryRun: true,
        });
        return toTextContent({ dryRun: true, wouldReconcile: true });
      }
      const caller = router.createCaller({});
      const result = await caller.reconcilerKick();
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.reconciler.kick",
        input: { dryRun },
        dryRun: false,
        result,
      });
      return toTextContent(result);
    },
  );
}
