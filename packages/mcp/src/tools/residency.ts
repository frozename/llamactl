import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { getAuthenticatedAgentClientByName } from "@llamactl/cli/dispatcher";
import { currentSessionRefcounts } from "@llamactl/core/residency/sessions";
import {
  MANAGED_PROFILE_PROTOCOL_VERSION,
  RESIDENCY_APPLY_PROFILE_TOOL,
  RESIDENCY_CALIBRATION_KEY_TOOL,
  RESIDENCY_CONTROL_TOOL,
  type ResidencyApplyProfileResult,
  residencyApplyProfileToolInput,
  residencyCalibrationKeyInput,
  residencyControlInput,
  type ResidencyControlResult,
  router,
} from "@llamactl/remote";
import { appendAudit, type TextContentEnvelope, toTextContent } from "@novaproto/mcp-shared";
import { z } from "zod";

import { SERVER_SLUG } from "./shared.js";

export function registerResidencyTools(server: McpServer): void {
  registerResidencyControl(server);
  registerCalibrationKey(server);
  registerResidencyStatus(server);
  registerResidencyPlan(server);
  registerResidencyProfiles(server);
  registerResidencyEvictIdle(server);
  registerResidencyApplyProfile(server);
  registerResidencyCancelOperation(server);
  registerResidencyForceUnload(server);
  registerResidencyResolveInferenceHold(server);
  registerResidencyReleaseSession(server);
}

function missingProcedure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = "code" in error ? error.code : undefined;
  const data = "data" in error ? error.data : null;
  return (
    code === "NOT_FOUND" ||
    (typeof data === "object" && data !== null && "code" in data && data.code === "NOT_FOUND")
  );
}

// The managed read tools report every owner failure (resolution, transport,
// abort or an owner-side error) as ManagedOwnerUnavailable; `detail` carries the
// underlying error message so the cause is not lost.
function managedOwnerUnavailablePayload(
  node: string,
  error: unknown,
): { reason: "ManagedOwnerUnavailable"; node: string; detail: string } {
  const detail = error instanceof Error ? error.message : String(error);
  return { reason: "ManagedOwnerUnavailable", node, detail };
}

function managedOwnerUnavailable(
  node: string,
  error: unknown,
): ReturnType<typeof toTextContent> & { isError: true } {
  return { ...toTextContent(managedOwnerUnavailablePayload(node, error)), isError: true };
}

// #284 (DF-11): the cancel (or its dry-run preview) sent to the authenticated
// managed agent named by `node` instead of this MCP process's controller
// registry, so it reaches switches the owner process started. It returns the
// parsed payload so the tool can audit it as `result` before rendering it.
async function managedCancelOperation(
  node: string | undefined,
  operationId: string,
  dryRun: boolean,
  signal: AbortSignal,
): Promise<{ payload: unknown; isError: boolean }> {
  if (node === undefined) {
    return {
      payload: { reason: "ManagedOwnerUnavailable", detail: "managed: true requires node" },
      isError: true,
    };
  }
  try {
    const client = getAuthenticatedAgentClientByName(node);
    const result = dryRun
      ? await client.residencyCancelOperationPreview.query({ operationId }, { signal })
      : await client.residencyCancelOperation.mutate({ operationId, confirm: true }, { signal });
    return { payload: result, isError: !result.ok };
  } catch (error) {
    return { payload: managedOwnerUnavailablePayload(node, error), isError: true };
  }
}

function managedCancelContent(managed: {
  payload: unknown;
  isError: boolean;
}): ReturnType<typeof toTextContent> & { isError?: true } {
  return { ...toTextContent(managed.payload), ...(managed.isError ? { isError: true } : {}) };
}

function registerResidencyControl(server: McpServer): void {
  server.registerTool(
    RESIDENCY_CONTROL_TOOL,
    {
      title: "Manage workload residency on one node",
      description:
        "Preview a load or unload on the named authenticated managed agent. Dry-run is the default. Set dryRun to false and confirm to true to execute under the owner's capacity, policy and lease checks. For unload, drainTimeoutMs (1-60000 ms) waits for active requests to drain before the stop.",
      inputSchema: residencyControlInput,
      annotations: { destructiveHint: true, readOnlyHint: false },
    },
    async ({ action, node, workload, dryRun, confirm, drainTimeoutMs }, { signal }) => {
      const target = { action, node, workload };
      // #284 (DF-11): the wait must travel to the owner and into the audit row,
      // otherwise an MCP drained unload stops immediately like the old handler.
      const input = {
        ...target,
        dryRun,
        confirm,
        ...(drainTimeoutMs === undefined ? {} : { drainTimeoutMs }),
      };
      let result: ResidencyControlResult;
      if (!dryRun && !confirm) {
        result = { ...target, ok: false, reason: "ConfirmationRequired" };
      } else {
        try {
          const client = getAuthenticatedAgentClientByName(node);
          result = await client.residencyControl.mutate(input, { signal });
        } catch (error) {
          const reason = missingProcedure(error)
            ? "ManagedControlUnavailable"
            : "ControlTransportError";
          result = { ...target, ok: false, reason };
        }
      }
      appendAudit({ server: SERVER_SLUG, tool: RESIDENCY_CONTROL_TOOL, input, dryRun, result });
      return { ...toTextContent(result), ...(result.ok ? {} : { isError: true }) };
    },
  );
}

function registerCalibrationKey(server: McpServer): void {
  server.registerTool(
    RESIDENCY_CALIBRATION_KEY_TOOL,
    {
      title: "Read the owner calibration key",
      description:
        "Read the exact compiled launch key and prospective memory charge from one authenticated managed agent.",
      inputSchema: residencyCalibrationKeyInput,
      annotations: { readOnlyHint: true },
    },
    async (input, { signal }) => {
      try {
        const client = getAuthenticatedAgentClientByName(input.node);
        return toTextContent(await client.residencyCalibrationKey.query(input, { signal }));
      } catch (error) {
        const reason = missingProcedure(error)
          ? "ManagedCalibrationIdentityUnavailable"
          : "ManagedCalibrationOwnerUnavailable";
        return { ...toTextContent({ reason }), isError: true };
      }
    },
  );
}

function registerResidencyStatus(server: McpServer): void {
  server.registerTool(
    "llamactl.residency.status",
    {
      title: "Node residency status",
      description:
        "Read-only. Mirrors the remote residencyStatus procedure. nodeRun/policy/budget come from the NodeRun matched by metadata.name, while the store section is always the serving process's own node-local residency store (scope \"serving-process\"), not `node`'s coordinator state. The leases section is this serving process's lease/drain registry snapshot: per-workload phase, epoch, active lease count, waiters and recent forced-unload audit. It reports status \"unavailable\" when no lease registry is installed. The omlxNative section reports, for each oMLX ModelHost on `node`, whether the native residency contract is used (native), the whole-process path is declared (process-fallback), or the state is unknown with a reason; it is probed and cached only on the serving process. The idleEviction section is an advisory read-out of the NodeRun idle-evict window against this serving process's ready lifecycle rows and lease activity, reported only when `node` is the serving node; nothing is evicted. The switchGates section is an advisory read-out of the NodeRun switchCooldownSeconds (from the last succeeded profile switch in this serving process's store) and minResidencySeconds (per ready lifecycle row), reported only when `node` is the serving node; a `held` resident would block a switch only if the target profile evicts it, and nothing is refused or switched. The ranking section is an advisory read-out of the ranking signals the unified proxy applies on the serving node (resident set, drain charge, cooldown/min-residency charge, in-flight load credit loadCredited, drain and degraded tiers); it is disabled when every ranking knob is 0 and never ranks anything. The effectivePolicy section lists every residency knob as resolved for `node`, in policy key order, with its value and whether it came from the defaults (defaulted), whether or not a NodeRun exists; it never changes anything. The sessions section is this serving process's session registry snapshot: idle timeout plus per-session workload, refs, idleMs and expiresInMs; it reports status \"unavailable\" when no session registry is installed, the registry cannot be read, or it has no snapshot. The optional `knobScopeWarnings` field lists, sorted by NodeRun metadata.name, the nodeRunKnobScopeMismatch text for each NodeRun whose metadata.name equals `node` or whose spec.node equals `node` and whose spec.budget/spec.residency are keyed by a metadata.name that differs from spec.node; the field is omitted when there are none; nothing is refused. The optional `inertKnobWarnings` field lists the nodeRunInertKnobWarnings text when the NodeRun selected by metadata.name sets spec.budget.memoryGiB next to spec.residency.safetyMarginRatio (the explicit budget makes the ratio inert); it is omitted when there is none; nothing is refused. With `managed: true` the call goes to the authenticated managed agent named by `node` through kubeconfig. A node that is not a pinned authenticated agent, or one that cannot be reached, returns `isError` with reason `ManagedOwnerUnavailable` and a `detail` carrying the error message. With `includeGenerations: true` the query also asks for the owner's verified native generations (nativeGenerationsObservedAtMs, nativeGenerations), which only a managed owner answering its own node returns; the key is forwarded only when true.",
      inputSchema: {
        node: z.string().min(1).describe("Name of the NodeRun to inspect."),
        managed: z
          .boolean()
          .optional()
          .describe(
            "Read the named authenticated managed owner's own residencyStatus (its managed section, owner-scoped store and leases) instead of this MCP process's local view.",
          ),
        includeGenerations: z
          .boolean()
          .optional()
          .describe(
            "Include the managed owner's verified native generations (nativeGenerationsObservedAtMs, nativeGenerations), as llamactl residency status --json --include-generations does. Only an owned query returns them; combine with managed: true.",
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async (input, { signal }) => {
      const query =
        input.includeGenerations === true
          ? { node: input.node, includeGenerations: true as const }
          : { node: input.node };
      if (input.managed === true) {
        try {
          const client = getAuthenticatedAgentClientByName(input.node);
          return toTextContent(await client.residencyStatus.query(query, { signal }));
        } catch (error) {
          return managedOwnerUnavailable(input.node, error);
        }
      }
      const caller = router.createCaller({});
      return toTextContent(await caller.residencyStatus(query));
    },
  );
}

function registerResidencyPlan(server: McpServer): void {
  server.registerTool(
    "llamactl.residency.plan",
    {
      title: "Node residency plan (dry run)",
      description:
        "Read-only. Mirrors the remote residencyPlan query: a dry-run profile switch that returns the budget source, victims, replacements and protected workloads, or a refusal reason. It never starts, stops or loads a workload and never writes the residency store. The optional `knobScopeWarnings` field lists, sorted by NodeRun metadata.name, the nodeRunKnobScopeMismatch text for each mis-scoped NodeRun named `node` or with spec.node `node`; the optional `inertKnobWarnings` field lists the nodeRunInertKnobWarnings text for the NodeRun selected by `node`. `inertKnobWarnings` travels only with `budget`, so a refusal that stops before sizing never carries it; `knobScopeWarnings` also travels on a refusal that stops before sizing (StoreUnreadable, NotOptedIn, UnknownState, DuplicateId, UnknownMemory, LifecycleUnreadable). Each is omitted when there is nothing to warn about; nothing is refused. With `managed: true` the call goes to the authenticated managed agent named by `node` through kubeconfig. A node that is not a pinned authenticated agent, or one that cannot be reached, returns `isError` with reason `ManagedOwnerUnavailable` and a `detail` carrying the error message.",
      inputSchema: {
        node: z.string().min(1).describe("Name of the NodeRun to plan against."),
        to: z.string().min(1).describe("Target residency profile to switch to."),
        from: z
          .string()
          .min(1)
          .optional()
          .describe("Current residency profile; inferred when omitted."),
        managed: z
          .boolean()
          .optional()
          .describe(
            "Plan against the named authenticated managed owner, the read-only preview of llamactl.residency.applyProfile with managed: true.",
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async (input, { signal }) => {
      const { node, to, from } = input;
      if (input.managed === true) {
        try {
          const client = getAuthenticatedAgentClientByName(node);
          return toTextContent(
            await client.residencyPlan.query(
              { node, to, ...(from !== undefined ? { from } : {}) },
              { signal },
            ),
          );
        } catch (error) {
          return managedOwnerUnavailable(node, error);
        }
      }
      const caller = router.createCaller({});
      const result = await caller.residencyPlan({
        node,
        to,
        ...(from !== undefined ? { from } : {}),
      });
      return toTextContent(result);
    },
  );
}

async function managedProfile(
  profile: Omit<z.output<typeof residencyApplyProfileToolInput>, "managed">,
  signal: AbortSignal,
): Promise<
  | ResidencyApplyProfileResult
  | (Omit<ResidencyApplyProfileResult, "outcome"> & { outcome: "unknown" })
> {
  try {
    const client = getAuthenticatedAgentClientByName(profile.node);
    return await client.residencyApplyManagedProfile.mutate(
      { ...profile, version: MANAGED_PROFILE_PROTOCOL_VERSION },
      { signal },
    );
  } catch (error) {
    const unsupported = missingProcedure(error);
    const unknown = !unsupported && !profile.dryRun;
    return {
      ok: false,
      outcome: unknown ? "unknown" : "refused",
      dryRun: profile.dryRun,
      node: profile.node,
      to: profile.to,
      from: profile.from ?? null,
      steps: [],
      deferred: [],
      refusal: unsupported
        ? {
            reason: "ManagedProfileUnavailable",
            detail: "the agent does not support managed profile version 1",
          }
        : {
            reason: unknown ? "ProfileOutcomeUnknown" : "ProfileTransportError",
            detail: "the managed profile result could not be retrieved",
          },
    };
  }
}

// #284 (DF-11): the read-only projection of the residencyProfiles query. The
// input is `{ node, managed? }` and the call forwards only `{ node }`, so it
// still can never switch a profile or touch a workload.
function registerResidencyProfiles(server: McpServer): void {
  server.registerTool(
    "llamactl.residency.profiles",
    {
      title: "Node residency profiles",
      description:
        "Read-only. Mirrors the remote residencyProfiles query: lists the residency profiles (valid --to targets for llamactl.residency.plan / applyProfile) declared on `node`'s ModelRun and ModelHost manifests via llamactl.io/residency-profiles, each with its member workloads (kind, protected, disabled), plus pinned unannotated workloads and duplicate workload ids. It parses manifests only: it never reads the residency store, never probes processes and never starts, stops or loads a workload. With `managed: true` the call goes to the authenticated managed agent named by `node` through kubeconfig. A node that is not a pinned authenticated agent, or one that cannot be reached, returns `isError` with reason `ManagedOwnerUnavailable` and a `detail` carrying the error message.",
      inputSchema: {
        node: z
          .string()
          .min(1)
          .describe(
            "Name of the node whose ModelRun/ModelHost manifests declare the residency profiles.",
          ),
        managed: z
          .boolean()
          .optional()
          .describe(
            "List the profiles declared on the named authenticated managed owner's own manifests (the --to targets llamactl.residency.plan / applyProfile accept with managed: true) instead of this MCP process's manifests.",
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async (input, { signal }) => {
      if (input.managed === true) {
        try {
          const client = getAuthenticatedAgentClientByName(input.node);
          return toTextContent(
            await client.residencyProfiles.query({ node: input.node }, { signal }),
          );
        } catch (error) {
          return managedOwnerUnavailable(input.node, error);
        }
      }
      const caller = router.createCaller({});
      return toTextContent(await caller.residencyProfiles({ node: input.node }));
    },
  );
}

// #519: the read-only projection of residencyEvictIdle's dry run. The input
// is `{ node, managed? }` and both paths pass `{ node }` only, so a stray
// `targets` argument can never turn this preview into the wet eviction.
function registerResidencyEvictIdle(server: McpServer): void {
  server.registerTool(
    "llamactl.residency.evictIdle",
    {
      title: "Idle eviction preview (dry run)",
      description:
        "Read-only. Mirrors the dry run of the remote residencyEvictIdle mutation: it takes `node` and an optional `managed` flag and never sends targets, so it never stamps the idle hold or stops a workload; the wet run stays `llamactl residency evict-idle --node <name> --yes`, which stamps the durable llamactl.io/idle-evicted-at hold first. Returns the idle-evict window and one row per ready resident (would-evict with kind, or skipped NotDue / MinResidency / SessionsActive / SessionsUnknown); a NotDue or MinResidency row whose window is still ahead carries dueAtMs, the earliest instant it could be evicted, or ok:false with Disabled, NotServingNode, LeasesUnavailable, StoreUnreadable or LifecycleUnreadable. Without `managed` it is process-local: it reads the lease registry, session registry and node-local residency store of the MCP server's own process. `ok` and `ok:false` results carry `knobScopeWarnings`: the `nodeRunKnobScopeMismatch` text for each mis-scoped NodeRun named `node` or with spec.node `node`; the key is omitted when there are none. With `managed: true` the call goes to the authenticated managed agent named by `node` through kubeconfig and previews that owner's own dry run, still with `node` only. A node that is not a pinned authenticated agent, or one that cannot be reached, returns `isError` with reason `ManagedOwnerUnavailable` and a `detail` carrying the error message.",
      inputSchema: {
        node: z
          .string()
          .min(1)
          .describe("Name of the NodeRun / serving node to preview idle eviction for."),
        managed: z
          .boolean()
          .optional()
          .describe(
            "Preview idle eviction on the named authenticated managed owner (its own window, lease registry and residency store) instead of this MCP process's local view.",
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async (input, { signal }) => {
      if (input.managed === true) {
        try {
          const client = getAuthenticatedAgentClientByName(input.node);
          return toTextContent(
            await client.residencyEvictIdle.mutate({ node: input.node }, { signal }),
          );
        } catch (error) {
          return managedOwnerUnavailable(input.node, error);
        }
      }
      const caller = router.createCaller({});
      return toTextContent(await caller.residencyEvictIdle({ node: input.node }));
    },
  );
}

function registerResidencyApplyProfile(server: McpServer): void {
  server.registerTool(
    RESIDENCY_APPLY_PROFILE_TOOL,
    {
      title: "Apply a residency profile switch (dry-run by default)",
      description:
        "Preview a profile switch without mutating state. Use managed: true for the named authenticated owner. Execution stops victims, starts replacements and records an operation. Set dryRun: false and confirm: true to execute. When the planned NodeRun sets an explicit spec.budget.memoryGiB next to spec.residency.safetyMarginRatio, the result carries inertKnobWarnings (the residency plan's advisory text); refusals made before planning never carry it, and nothing is refused. The result also carries `knobScopeWarnings` (the plan's nodeRunKnobScopeMismatch text) on dry-run and wet results and on every planner refusal, ahead of `inertKnobWarnings`; `NotServingNode` and `ControllerActive` refusals happen before planning and carry neither.",
      inputSchema: residencyApplyProfileToolInput,
      annotations: { destructiveHint: true, readOnlyHint: false },
    },
    async ({ managed, ...input }, { signal }) => {
      const { dryRun, confirm } = input;
      if (!dryRun && !confirm) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "refusing without confirm: true; a profile switch stops and starts workloads",
            },
          ],
        };
      }
      const result = managed
        ? await managedProfile(input, signal)
        : await router.createCaller({}).residencyApplyProfile(input);
      appendAudit({
        server: SERVER_SLUG,
        tool: RESIDENCY_APPLY_PROFILE_TOOL,
        input: { ...input, managed },
        dryRun,
        result,
      });
      return { ...toTextContent(result), ...(result.ok ? {} : { isError: true }) };
    },
  );
}

function registerResidencyCancelOperation(server: McpServer): void {
  server.registerTool(
    "llamactl.residency.cancelOperation",
    {
      title: "Cancel an in-flight residency profile switch",
      description:
        "Mirrors the remote residencyCancelOperation mutation. The id comes from llamactl.residency.applyProfile (operationId / busy.operationId / inFlightOperationId) or residency status. Returns cancel-requested / not-found / already-terminal / not-owned-by-this-process. cancel-requested means the abort was delivered and the switch stops at its next step boundary; the recorded outcome lives on the operation. Without `managed` it is process-local: it reaches only switches running in this MCP server process. `confirm: true` is required. `dryRun: true` previews the cancel without `confirm` through the read-only residencyCancelOperationPreview query: it returns would-request-cancel / not-found / already-terminal / not-owned-by-this-process with `dryRun: true` (isError unless would-request-cancel) and never delivers the abort. With `managed: true` and `node` the preview or cancel goes to the authenticated managed agent named by `node` through kubeconfig; a missing, non-agent or unreachable node returns `isError` with reason `ManagedOwnerUnavailable`.",
      inputSchema: {
        operationId: z.string().min(1).describe("Id of the in-flight profile-switch operation."),
        confirm: z.boolean().default(false).describe("Must be true to request the cancel."),
        dryRun: z
          .boolean()
          .default(false)
          .describe(
            "Preview what the cancel would answer without delivering the abort; confirm is not required.",
          ),
        managed: z
          .boolean()
          .optional()
          .describe(
            "Send the cancel (or the dryRun preview) to the authenticated managed owner named by node, which runs switches started by llamactl.residency.applyProfile with managed: true, instead of this MCP process.",
          ),
        node: z
          .string()
          .min(1)
          .optional()
          .describe("Authenticated managed agent to cancel on; required with managed: true."),
      },
      annotations: { destructiveHint: true, readOnlyHint: false },
    },
    async ({ operationId, confirm, dryRun, managed, node }, { signal }) => {
      if (dryRun) {
        if (managed === true) {
          const managedResult = await managedCancelOperation(node, operationId, true, signal);
          appendAudit({
            server: SERVER_SLUG,
            tool: "llamactl.residency.cancelOperation",
            input: { operationId, dryRun: true, managed: true, node },
            dryRun: true,
            result: managedResult.payload,
          });
          return managedCancelContent(managedResult);
        }
        const caller = router.createCaller({});
        const result = await caller.residencyCancelOperationPreview({ operationId });
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.residency.cancelOperation",
          input: { operationId, dryRun: true },
          dryRun: true,
          result,
        });
        return { ...toTextContent(result), ...(result.ok ? {} : { isError: true }) };
      }
      if (!confirm) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "refusing without confirm: true; cancelling aborts an in-flight profile switch",
            },
          ],
        };
      }
      if (managed === true) {
        const managedResult = await managedCancelOperation(node, operationId, false, signal);
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.residency.cancelOperation",
          input: { operationId, managed: true, node },
          dryRun: false,
          result: managedResult.payload,
        });
        return managedCancelContent(managedResult);
      }
      const caller = router.createCaller({});
      const result = await caller.residencyCancelOperation({ operationId, confirm: true });
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.residency.cancelOperation",
        input: { operationId },
        dryRun: false,
        result,
      });
      return { ...toTextContent(result), ...(result.ok ? {} : { isError: true }) };
    },
  );
}

function previewReleaseSession(sessionId: string, force: boolean): Record<string, unknown> {
  const registry = currentSessionRefcounts();
  if (registry === null) {
    return {
      ok: false,
      dryRun: true,
      reason: "Unavailable",
      sessionId,
      detail: "no session registry installed; nothing to release",
    };
  }
  try {
    if (registry.releaseSession === undefined) {
      return {
        ok: false,
        dryRun: true,
        reason: "Unavailable",
        sessionId,
        detail: "the installed session registry does not support per-session release",
      };
    }
    if (registry.snapshot === undefined) {
      return {
        ok: false,
        dryRun: true,
        reason: "SessionsUnknown",
        sessionId,
        detail: `session registry could not preview ${sessionId} (no snapshot)`,
      };
    }
    const row = registry.snapshot().sessions.find((s) => s.sessionId === sessionId);
    if (row === undefined) {
      return {
        ok: false,
        dryRun: true,
        reason: "SessionNotFound",
        sessionId,
        detail: `no live session ${sessionId} (unknown or idled out)`,
      };
    }
    if (row.refs > 0 && !force) {
      return {
        ok: false,
        dryRun: true,
        reason: "SessionInFlight",
        sessionId,
        workload: row.workload,
        refs: row.refs,
        detail: `session ${sessionId} has ${String(row.refs)} in-flight request(s) on ${row.workload}; retry once they settle or pass force`,
      };
    }
    return {
      ok: true,
      dryRun: true,
      sessionId,
      workload: row.workload,
      refs: row.refs,
      forced: row.refs > 0,
      source: "operator",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      dryRun: true,
      reason: "SessionsUnknown",
      sessionId,
      // Same wording as releaseResidencySession, so a registry that throws the
      // same error from snapshot() and releaseSession previews identically.
      detail: `session registry could not release ${sessionId} (${msg})`,
    };
  }
}

// #284 (DF-11): managed owner routing for releaseSession. The owner's own
// refusals pass through with their payload; only resolution, transport or
// abort failures become ManagedOwnerUnavailable, with `detail` carrying the
// underlying error message.
async function releaseSessionOnOwner(
  node: string | undefined,
  sessionId: string,
  force: boolean,
  dryRun: boolean,
  signal: AbortSignal,
): Promise<{ payload: unknown; isError: boolean }> {
  if (node === undefined) {
    return {
      payload: { reason: "ManagedOwnerUnavailable", detail: "managed: true requires node" },
      isError: true,
    };
  }
  try {
    const client = getAuthenticatedAgentClientByName(node);
    if (dryRun) {
      const preview = await client.residencyReleaseSessionPreview.query(
        { sessionId, force },
        { signal },
      );
      return { payload: preview, isError: !preview.ok };
    }
    const result = await client.residencyReleaseSession.mutate(
      { sessionId, force, confirm: true },
      { signal },
    );
    return { payload: result, isError: !result.ok };
  } catch (error) {
    return {
      payload: {
        reason: "ManagedOwnerUnavailable",
        node,
        detail: error instanceof Error ? error.message : String(error),
      },
      isError: true,
    };
  }
}

// Keeps the managed blocks' isError envelope in one place so the handler
// stays under the cognitive-complexity budget.
function ownerReleaseResult(
  owner: Awaited<ReturnType<typeof releaseSessionOnOwner>>,
): TextContentEnvelope {
  return { ...toTextContent(owner.payload), ...(owner.isError ? { isError: true } : {}) };
}

function registerResidencyReleaseSession(server: McpServer): void {
  server.registerTool(
    "llamactl.residency.releaseSession",
    {
      title: "Release one residency session binding",
      description:
        "Mirrors the remote residencyReleaseSession mutation (#520). Drops one session binding by id and nothing else: it never drains, revokes leases or stops a workload, so the DF-05 leases of in-flight requests stay held and LeasesActive still fences their stop. An idle binding (refs 0) is dropped; a binding with in-flight requests refuses SessionInFlight unless `force: true`. Other refusals: Unavailable (no session registry), SessionNotFound, SessionsUnknown. Without `managed` it is process-local: it reaches only the session registry installed in this MCP server process. `confirm: true` is required. `dryRun: true` previews the release without `confirm`: it reads the session registry snapshot instead of releasing and never drops the binding. The preview returns the real call's payload plus `dryRun: true` (isError on a refusal) for an idle, in-flight or unknown id, no session registry, a registry without per-session release, and a registry that throws the same error from snapshot and releaseSession. It differs in two cases: a registry with releaseSession but no snapshot refuses the preview as SessionsUnknown ('could not preview <id> (no snapshot)') while the real call releases, and a registry whose snapshot throws refuses the preview as SessionsUnknown with the snapshot error whatever its releaseSession would do. With `managed: true` and `node` the preview or release goes to the authenticated managed agent named by `node` through kubeconfig; a missing, non-agent or unreachable node returns `isError` with reason `ManagedOwnerUnavailable`.",
      inputSchema: {
        sessionId: z
          .string()
          .min(1)
          .max(128)
          .regex(/^[A-Za-z0-9._:-]+$/)
          .describe("Session id to release (same bounds as the session header)."),
        force: z
          .boolean()
          .default(false)
          .describe("Drop the binding even with in-flight requests; their leases stay held."),
        dryRun: z
          .boolean()
          .default(false)
          .describe("Preview the release without dropping the binding; confirm is not required."),
        confirm: z.boolean().default(false).describe("Must be true to release the binding."),
        managed: z
          .boolean()
          .optional()
          .describe(
            "Send the release (or the dryRun preview) to the authenticated managed owner named by node, whose session registry holds the binding, instead of this MCP process.",
          ),
        node: z
          .string()
          .min(1)
          .optional()
          .describe("Authenticated managed agent to release on; required with managed: true."),
      },
      annotations: { destructiveHint: true, readOnlyHint: false },
    },
    async ({ sessionId, force, dryRun, confirm, managed, node }, { signal }) => {
      if (dryRun) {
        if (managed === true) {
          const owner = await releaseSessionOnOwner(node, sessionId, force, true, signal);
          appendAudit({
            server: SERVER_SLUG,
            tool: "llamactl.residency.releaseSession",
            input: { sessionId, force, dryRun: true, managed: true, node },
            dryRun: true,
            result: owner.payload,
          });
          return ownerReleaseResult(owner);
        }
        const preview = previewReleaseSession(sessionId, force);
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.residency.releaseSession",
          input: { sessionId, force, dryRun: true },
          dryRun: true,
          result: preview,
        });
        return { ...toTextContent(preview), ...(preview["ok"] === true ? {} : { isError: true }) };
      }
      if (!confirm) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "refusing without confirm: true; releasing a session lets its workload be unloaded",
            },
          ],
        };
      }
      if (managed === true) {
        const owner = await releaseSessionOnOwner(node, sessionId, force, false, signal);
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.residency.releaseSession",
          input: { sessionId, force, managed: true, node },
          dryRun: false,
          result: owner.payload,
        });
        return ownerReleaseResult(owner);
      }
      const caller = router.createCaller({});
      const result = await caller.residencyReleaseSession({ sessionId, force, confirm: true });
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.residency.releaseSession",
        input: { sessionId, force },
        dryRun: false,
        result,
      });
      return { ...toTextContent(result), ...(result.ok ? {} : { isError: true }) };
    },
  );
}

async function managedForceUnload(
  node: string | undefined,
  workload: string,
  reason: string,
  dryRun: boolean,
  signal: AbortSignal,
): Promise<ReturnType<typeof toTextContent> & { isError?: true }> {
  let payload: unknown;
  let isError = true;
  if (node === undefined) {
    payload = { reason: "ManagedOwnerUnavailable", detail: "managed: true requires node" };
  } else {
    try {
      const client = getAuthenticatedAgentClientByName(node);
      const result = dryRun
        ? await client.residencyForceUnloadPreview.query({ workload, reason }, { signal })
        : await client.residencyForceUnload.mutate({ workload, reason, confirm: true }, { signal });
      payload = result;
      isError = !result.ok;
    } catch (error) {
      payload = {
        reason: "ManagedOwnerUnavailable",
        node,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
  appendAudit({
    server: SERVER_SLUG,
    tool: "llamactl.residency.forceUnload",
    input: { dryRun, workload, reason, managed: true, node },
    dryRun,
    result: payload,
  });
  return { ...toTextContent(payload), ...(isError ? { isError: true } : {}) };
}

function registerResidencyForceUnload(server: McpServer): void {
  server.registerTool(
    "llamactl.residency.forceUnload",
    {
      title: "Force-unload a workload through the lease fence",
      description:
        "Operator override of the stop fence: revokes any active leases on the workload, unloads it and audits the action as an operator override ('operator: <reason>'). Destructive — in-flight requests are aborted. `confirm: true` is required. `dryRun: true` sends the read-only residencyForceUnloadPreview query instead (confirm is not required): it returns kind, currentEpoch, wouldRevoke (the lease ids the real call would revoke) and wouldReleaseSessions ([] when no session registry is installed) with dryRun: true, or the same Unavailable, UnknownWorkload, DrainInProgress and AlreadyUnloaded refusals the real call returns, as isError; a session registry that cannot list sessions refuses the preview as Unavailable. It never drains, revokes leases, releases sessions or stops anything, and the real call refuses and releases nothing on those refusals. An idle unload (no leases held) writes no lease audit row. It also drops every session bound to the workload (the override for the stop fence's SessionsActive refusal) and lists their ids in `releasedSessions`. To drop one binding without unloading, use llamactl.residency.releaseSession. Without `managed` both calls run inside this MCP server's own process. With `managed: true` and `node` the preview or the forced unload goes to the authenticated managed agent named by `node` through kubeconfig (the confirm refusal still comes first). A managed runtime currently refuses the wet unload with ManagedForceUnloadRequiresOwner; that refusal, a missing, non-agent or unreachable node, and any other owner-side error return `isError` with reason `ManagedOwnerUnavailable` and a `detail`. An `ok: false` refusal from an agent without the managed marker passes through as `isError`.",
      inputSchema: {
        workload: z.string().min(1).describe("metadata.name of the ModelRun or ModelHost."),
        reason: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("Why the operator is forcing the unload; audited."),
        confirm: z.boolean().default(false).describe("Must be true to perform the unload."),
        dryRun: z.boolean().default(false),
        managed: z
          .boolean()
          .optional()
          .describe(
            "Send the forced unload (or the dryRun preview) to the authenticated managed owner named by node instead of this MCP process.",
          ),
        node: z
          .string()
          .min(1)
          .optional()
          .describe("Authenticated managed agent to force-unload on; required with managed: true."),
      },
      annotations: { destructiveHint: true },
    },
    async ({ workload, reason, confirm, dryRun, managed, node }, { signal }) => {
      if (dryRun) {
        if (managed === true) {
          return await managedForceUnload(node, workload, reason, true, signal);
        }
        const result = await router
          .createCaller({})
          .residencyForceUnloadPreview({ workload, reason });
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.residency.forceUnload",
          input: { dryRun: true, workload, reason },
          dryRun: true,
          result,
        });
        return { ...toTextContent(result), ...(result.ok ? {} : { isError: true }) };
      }
      if (!confirm) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "refusing without confirm: true; a forced unload revokes active leases",
            },
          ],
        };
      }
      if (managed === true) {
        return await managedForceUnload(node, workload, reason, false, signal);
      }
      const caller = router.createCaller({});
      const result = await caller.residencyForceUnload({ workload, reason, confirm: true });
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.residency.forceUnload",
        input: { dryRun, workload, reason },
        dryRun: false,
        result,
      });
      return { ...toTextContent(result), ...(result.ok ? {} : { isError: true }) };
    },
  );
}

const RESOLVE_INFERENCE_HOLD_TOOL = "llamactl.residency.resolveInferenceHold";

// The resolution (or its dryRun preview) sent to the authenticated managed
// agent named by `node`, whose recovery owns the hold journal and the fence.
// Resolution, transport and owner-side errors become ManagedOwnerUnavailable.
async function managedResolveInferenceHold(
  node: string | undefined,
  workload: string,
  reason: string,
  dryRun: boolean,
  signal: AbortSignal,
): Promise<ReturnType<typeof toTextContent> & { isError?: true }> {
  let payload: unknown;
  let isError = true;
  if (node === undefined) {
    payload = { reason: "ManagedOwnerUnavailable", detail: "managed: true requires node" };
  } else {
    try {
      const client = getAuthenticatedAgentClientByName(node);
      const result = dryRun
        ? await client.residencyResolveInferenceHoldPreview.query({ workload, reason }, { signal })
        : await client.residencyResolveInferenceHold.mutate(
            { workload, reason, confirm: true },
            { signal },
          );
      payload = result;
      isError = !result.ok;
    } catch (error) {
      payload = managedOwnerUnavailablePayload(node, error);
    }
  }
  appendAudit({
    server: SERVER_SLUG,
    tool: RESOLVE_INFERENCE_HOLD_TOOL,
    input: { dryRun, workload, reason, managed: true, node },
    dryRun,
    result: payload,
  });
  return { ...toTextContent(payload), ...(isError ? { isError: true } : {}) };
}

function registerResidencyResolveInferenceHold(server: McpServer): void {
  server.registerTool(
    RESOLVE_INFERENCE_HOLD_TOOL,
    {
      title: "Resolve a verified unresolved inference hold",
      description:
        "Mirrors the remote residencyResolveInferenceHold mutation. The owning agent verifies that the workload's llama.cpp engine answers /slots with every slot idle on consecutive reads, that the engine generation is unchanged or proven gone, and that nothing is in flight, then deletes the workload's prior-incarnation hold rows and the holds of its settled fenced dispatches in one transaction, writes an audit row with the reason, releases those holds' leases and clears the execution-group fence when no hold remains for the group. Any failed check refuses (isError) and changes nothing; a resolution that leaves the fence active returns outcome not_cleared as isError. Destructive: `confirm: true` is required. `dryRun: true` sends the read-only residencyResolveInferenceHoldPreview query instead (confirm is not required): the same verification, then wouldDeleteHoldIds and wouldClearFence, with the same refusals; it never deletes, releases, clears or audits. With `managed: true` and `node` the call goes to the authenticated managed agent named by `node` through kubeconfig (the confirm refusal still comes first); a missing, non-agent or unreachable node, or any owner-side error, returns isError with reason ManagedOwnerUnavailable and a detail. Without `managed` the call runs inside this MCP server's own process, which owns no hold journal, so it refuses with ManagedInferenceHoldRecoveryUnavailable.",
      inputSchema: {
        workload: z.string().trim().min(1).describe("metadata.name of the held workload."),
        reason: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .describe("Why the operator is resolving the hold; audited."),
        confirm: z.boolean().default(false).describe("Must be true to resolve the hold."),
        dryRun: z
          .boolean()
          .default(false)
          .describe("Preview the resolution without changing anything; confirm is not required."),
        managed: z
          .boolean()
          .optional()
          .describe(
            "Send the resolution (or the dryRun preview) to the authenticated managed owner named by node instead of this MCP process.",
          ),
        node: z
          .string()
          .min(1)
          .optional()
          .describe("Authenticated managed agent that owns the hold; required with managed: true."),
      },
      annotations: { destructiveHint: true, readOnlyHint: false },
    },
    async ({ workload, reason, confirm, dryRun, managed, node }, { signal }) => {
      if (dryRun) {
        if (managed === true) {
          return await managedResolveInferenceHold(node, workload, reason, true, signal);
        }
        const preview = await router
          .createCaller({})
          .residencyResolveInferenceHoldPreview({ workload, reason });
        return { ...toTextContent(preview), ...(preview.ok ? {} : { isError: true }) };
      }
      if (!confirm) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "refusing without confirm: true; resolving deletes verified inference holds and may clear the execution-group fence",
            },
          ],
        };
      }
      if (managed === true) {
        return await managedResolveInferenceHold(node, workload, reason, false, signal);
      }
      const result = await router
        .createCaller({})
        .residencyResolveInferenceHold({ workload, reason, confirm: true });
      return { ...toTextContent(result), ...(result.ok ? {} : { isError: true }) };
    },
  );
}
