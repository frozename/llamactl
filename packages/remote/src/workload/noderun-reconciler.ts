import type { NodeRun } from "./noderun-schema.js";

import { groupByNodes, normalizeNodeConcurrency, runNodeGroups } from "./node-concurrency.js";
import {
  DEFAULT_NODE_RPC_QUERY_TIMEOUT_MS,
  type NodeRpcPassState,
  NodeRpcSkippedError,
  NodeRpcTimeoutError,
  type NodeRpcTimeouts,
  withNodeRpcDeadline,
} from "./node-rpc-deadline.js";
import {
  applyNodeRun,
  type ArtifactResolver,
  type NodeRunApplyResult,
  type NodeRunInfraClient,
} from "./noderun-apply.js";
import { nodeRunInertKnobWarnings, nodeRunKnobScopeMismatch } from "./noderun-schema.js";
import {
  defaultNodeRunsDir,
  type InvalidNodeRunFile,
  listInvalidNodeRuns,
  listNodeRuns,
  listShadowedNodeRuns,
  saveNodeRun,
  type ShadowedNodeRunFile,
} from "./noderun-store.js";

/**
 * Single-pass NodeRun reconciliation. Iterates every persisted
 * NodeRun manifest under the workloads dir, calls applyNodeRun
 * against its target node, and persists the new status back into
 * the manifest file.
 *
 * Parallel to workload/reconciler.ts for ModelRun. Kept deliberately
 * separate because the diff semantics differ — ModelRun converges on
 * a single llama-server start/restart; NodeRun converges on a set
 * of infra packages and may issue many ops per pass.
 * Node queries carry the per-call deadline from node-rpc-deadline.ts, with the
 * same per-pass skip as reconcileOnce; mutations stay unbounded.
 * #221: with a resolveNodeIdentity, manifests sharing a physical node stay
 * serial while distinct nodes reconcile concurrently through a bounded pool;
 * without one the pass stays serial.
 * #519: each report carries the manifest's advisory knob warnings, never a refusal.
 */

export interface NodeRunReconcileReport {
  name: string;
  node: string;
  phase: NodeRunApplyResult["status"]["phase"];
  actions: number;
  errors: number;
  error?: string;
  /** #221: set only when the error is a node RPC deadline timeout or a
   *  per-pass skip after one (NodeRpcTimeoutError / NodeRpcSkippedError).
   *  The error message itself is unchanged. */
  reason?: "NodeUnreachable";
  /** Part of #519: advisory knob warnings for this manifest: the nodeRunKnobScopeMismatch
   *  text (when not null) followed by the nodeRunInertKnobWarnings texts. Omitted when
   *  empty. Never changes phase, actions or errors. */
  warnings?: string[];
}

export interface NodeRunReconcileResult {
  reports: NodeRunReconcileReport[];
  errors: number;
  /** Part of #519: advisory only — the valid NodeRun files that are shadowed by a
   *  same-`metadata.name` winner, so their knobs are never read. Omitted when there
   *  are none, never counted in `errors`, and independent of `opts.filter`: the
   *  report describes the directory, not the manifests this pass reconciled. */
  shadowed?: ShadowedNodeRunFile[];
  /** Part of #519: advisory only — the NodeRun files that fail validation and are
   *  therefore never reconciled. Omitted when there are none, never counted in
   *  `errors`, and independent of `opts.filter`: the report describes the directory,
   *  not the manifests this pass reconciled. */
  invalid?: InvalidNodeRunFile[];
}

export interface NodeRunReconcileOptions {
  workloadsDir?: string;
  /** Resolve the target node's client. Same structural shape tRPC
   *  uses; swap a mock in tests. */
  getClient: (nodeName: string) => NodeRunInfraClient;
  /** Build the ArtifactResolver bound to a specific client. Called
   *  once per manifest (cached inside applyNodeRun's own platform
   *  probe). CLI production wiring: makeSpecArtifactResolver. */
  getArtifactResolver: (nodeName: string, client: NodeRunInfraClient) => ArtifactResolver;
  /** Tick-level callback; fires as each manifest finishes. Reports may
   *  interleave across physical nodes (#221) and stay ordered within one;
   *  the returned `reports` array is always in manifest order. */
  onReport?: (report: NodeRunReconcileReport & { manifestName: string }) => void;
  /** Narrow the reconcile to a subset of manifests (e.g., "only
   *  those labelled env=dev"). */
  filter?: (m: NodeRun) => boolean;
  /** #221: per-call deadline for node queries (infraList, and any query the artifact
   *  resolver makes on the client it is handed). Default DEFAULT_NODE_RPC_QUERY_TIMEOUT_MS.
   *  Mutations are never bounded here: infraInstall downloads tarballs. */
  rpcTimeouts?: { queryMs?: number };
  /** #221: per-node query deadlines that override `rpcTimeouts.queryMs`. Any
   *  per-node mutateMs is ignored: NodeRun mutations (infraInstall downloads
   *  tarballs) stay unbounded. */
  rpcTimeoutsFor?: (nodeName: string) => Partial<NodeRpcTimeouts> | undefined;
  /** #221: maps a manifest's node name to its physical node identity. With a
   *  resolver, manifests sharing a physical node stay serial and distinct
   *  nodes reconcile concurrently; without one the pass stays fully serial. */
  resolveNodeIdentity?: (nodeName: string) => string | null;
  /** #221: bound on concurrent physical-node groups; applies only when
   *  resolveNodeIdentity is supplied. Defaults to
   *  DEFAULT_RECONCILE_NODE_CONCURRENCY. */
  nodeConcurrency?: number;
  /** Part of #519: lists the shadowed NodeRun files in the workloads dir.
   *  Defaults to listShadowedNodeRuns; a test seam for the advisory contract
   *  that a read failure never fails the pass. */
  listShadowed?: (dir: string) => ShadowedNodeRunFile[];
  /** Part of #519: lists the invalid NodeRun files in the workloads dir.
   *  Defaults to listInvalidNodeRuns; a test seam for the advisory contract
   *  that a read failure never fails the pass. */
  listInvalid?: (dir: string) => InvalidNodeRunFile[];
}

/** #221: bound node queries; leave .mutate unbounded (null) so a long infraInstall
 *  download never inherits a deadline. A node's `rpcTimeoutsFor` deadline overrides
 *  the pass default; its mutateMs is ignored. */
function nodeRunRpcTimeouts(opts: NodeRunReconcileOptions, node: string): NodeRpcTimeouts {
  return {
    queryMs:
      opts.rpcTimeoutsFor?.(node)?.queryMs ??
      opts.rpcTimeouts?.queryMs ??
      DEFAULT_NODE_RPC_QUERY_TIMEOUT_MS,
    mutateMs: null,
  };
}

/** #221: a node RPC deadline timeout, or a per-pass skip after one (as in reconciler.ts). */
function isNodeUnreachableError(err: unknown): boolean {
  return err instanceof NodeRpcTimeoutError || err instanceof NodeRpcSkippedError;
}

/** The report field for an error caught while reconciling one NodeRun. */
function nodeUnreachableField(err: unknown): Pick<NodeRunReconcileReport, "reason"> {
  return isNodeUnreachableError(err) ? { reason: "NodeUnreachable" } : {};
}

export async function reconcileNodeRunsOnce(
  opts: NodeRunReconcileOptions,
): Promise<NodeRunReconcileResult> {
  const dir = opts.workloadsDir ?? defaultNodeRunsDir();
  const manifests = listNodeRuns(dir);
  // Part of #519: advisory, so a read failure must never fail the pass.
  let shadowed: ShadowedNodeRunFile[] = [];
  try {
    shadowed = opts.listShadowed ? opts.listShadowed(dir) : listShadowedNodeRuns(dir);
  } catch {
    // The duplicate report is dropped; the reconcile itself still runs.
  }
  // Part of #519: advisory, so a read failure must never fail the pass.
  let invalid: InvalidNodeRunFile[] = [];
  try {
    invalid = opts.listInvalid ? opts.listInvalid(dir) : listInvalidNodeRuns(dir);
  } catch {
    // The invalid-file report is dropped; the reconcile itself still runs.
  }
  const filtered = opts.filter ? manifests.filter(opts.filter) : manifests;
  // One pass state per call: after a node's first timeout, its later NodeRuns in this
  // pass fail fast with NodeRpcSkippedError. The next pass tries the node again.
  const pass: NodeRpcPassState = { timedOut: new Map() };
  const identityOf = (node: string): string => opts.resolveNodeIdentity?.(node) ?? node;
  const keysOf = (manifest: NodeRun): readonly string[] => [identityOf(manifest.spec.node)];
  // Without a resolver every manifest may share a node: one serial group.
  const groups =
    opts.resolveNodeIdentity === undefined
      ? [Array.from({ length: filtered.length }, (_u, index) => index)]
      : groupByNodes(filtered, keysOf);
  const slotReports: NodeRunReconcileReport[][] = filtered.map((): NodeRunReconcileReport[] => []);
  const slotErrors: number[] = filtered.map((): number => 0);

  await runNodeGroups(groups, normalizeNodeConcurrency(opts.nodeConcurrency), async (index) => {
    const manifest = filtered[index];
    const slot = slotReports[index];
    if (manifest === undefined || slot === undefined) return;
    const name = manifest.metadata.name;
    const node = manifest.spec.node;
    const timeouts = nodeRunRpcTimeouts(opts, node);
    // #519: computed before the RPC so a failed node query still reports them.
    const scope = nodeRunKnobScopeMismatch(manifest);
    const warnings = [...(scope !== null ? [scope] : []), ...nodeRunInertKnobWarnings(manifest)];
    const warningsField = warnings.length > 0 ? { warnings } : {};
    try {
      const client = withNodeRpcDeadline(opts.getClient(node), node, timeouts, pass);
      const resolveArtifact = opts.getArtifactResolver(node, client);
      const result = await applyNodeRun(manifest, { client, resolveArtifact });
      const actionCount = result.actions.filter((a) => a.type !== "skip").length;
      const errorCount = result.outcomes.filter((o) => !o.ok).length;
      if (errorCount > 0) slotErrors[index] = 1;
      const report: NodeRunReconcileReport = {
        name,
        node,
        phase: result.status.phase,
        actions: actionCount,
        errors: errorCount,
        ...(result.error ? { error: result.error } : {}),
        ...warningsField,
      };
      slot.push(report);
      opts.onReport?.({ ...report, manifestName: name });
      // Persist the status so `get noderuns` reflects the latest pass.
      const persisted: NodeRun = { ...manifest, status: result.status };
      saveNodeRun(persisted, dir);
    } catch (err) {
      slotErrors[index] = 1;
      const message = (err as Error).message;
      const report: NodeRunReconcileReport = {
        name,
        node,
        phase: "Failed",
        actions: 0,
        errors: 1,
        error: message,
        ...nodeUnreachableField(err),
        ...warningsField,
      };
      slot.push(report);
      opts.onReport?.({ ...report, manifestName: name });
    }
  });

  return {
    reports: slotReports.flat(),
    errors: slotErrors.reduce((sum, count) => sum + count, 0),
    ...(shadowed.length > 0 ? { shadowed } : {}),
    ...(invalid.length > 0 ? { invalid } : {}),
  };
}
