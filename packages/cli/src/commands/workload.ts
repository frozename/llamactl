import type { ModelHostRuntimeStatus } from "@llamactl/core/engines/conditions";

import { ENGINES } from "@llamactl/core/engines";
import { readControllerHostHistory } from "@llamactl/core/engines/conditions";
import { modelhostPidFile, readModelHostState } from "@llamactl/core/engines/state";
import { resolveEnv } from "@llamactl/core/env";
import { isRecordedPidAlive } from "@llamactl/core/pidIdentity";
import { formatEndpoint, probeEndpointOwnership } from "@llamactl/core/probe";
import { hasManagedRuntimeMarker } from "@llamactl/core/residency/managed-runtime";
import { catalogQualificationStages, workloadRuntimeDir } from "@llamactl/core/workloadRuntime";
import {
  type ClusterNode,
  effectiveResidencyPolicy,
  config as kubecfg,
  type NodeClient,
  noderunApply,
  nodeRunKnobScopeWarnings,
  noderunSchema,
  noderunStore,
  workloadApply,
  workloadGatewayHandlers,
  workloadLock,
  workloadReconciler,
  type workloadSchema,
  workloadStatusEndpoint,
  workloadStore,
} from "@llamactl/remote";
import {
  externalManagerOf,
  LOCAL_NODE_ID,
  MANAGED_BY_LABEL,
  modelHostBindRefusal,
  modelHostExternalBindHost,
  type ModelHostManifest,
  ModelHostManifestSchema,
  specForEngine,
} from "@llamactl/remote/workload/modelhost-schema";
import {
  defaultModelHostDir,
  listModelHosts,
  parseModelHost,
  saveModelHost,
} from "@llamactl/remote/workload/modelhost-store";
import { resolve as resolvePath } from "node:path";
import { parse as parseYaml } from "yaml";

import { getGlobals, getNodeClientByName } from "../dispatcher.js";
import {
  readNodeContact,
  recordNodeAnswered,
  recordNodeFailed,
  sanitizeContactError,
} from "../node-contact.js";
import { required } from "../required.js";
import { existsSync, readFileSync, rmSync } from "../safe-fs.js";
import {
  formatNodeBudgetSource,
  formatNodeRunBudget,
  formatResidencyKnobs,
  makeSpecArtifactResolver,
  nodeRunBudgetLookup,
  nodeRunResidencyLookup,
} from "./noderun-helpers.js";

const APPLY_USAGE = `Usage: llamactl apply -f <manifest.yaml> [--evict <name>]... [--force]
       llamactl apply -f <manifest.yaml> --managed [--node <owner>] [--json]

Reconcile a ModelRun manifest against the target node:
  * If the node already runs the same rel with the same extraArgs,
    apply is a no-op and prints "unchanged".
  * If it runs a different config, the existing server is stopped and
    the new spec is started in its place.
  * If no server is running, the spec is started fresh.

The accepted manifest is persisted under $DEV_STORAGE/workloads/<name>.yaml
so 'llamactl get workloads' can list it afterwards.

--evict also applies to ModelHost manifests; --force is ModelRun-only.

--managed sends a ModelRun or ModelHost to an authenticated owner agent for
durable admission. Use --node when the manifest names an owner-local alias.

For a ModelHost with node: local while the controller service holds the
workloads lock, apply only validates the manifest and hands the start off
to the controller's next reconcile pass, so the engine runs under the
controller's limits rather than this shell's.

After a successful ModelRun or ModelHost apply whose rel's routing stage (the
catalog stage with qualification pin/applied overrides, #518) is experimental or
degraded, text output prints a 'qualification: <stage> (<detail>)' line and --json
carries qualificationStage. A ModelRun is keyed by spec.target.value and a
ModelHost by its first hostedModels rel. The stage is read from this node's
catalog and qualification overrides file.
`;

const GET_USAGE = `Usage: llamactl get workloads [--json]

List every workload manifest and the live phase of its target node
(Running / Stopped / Mismatch / Unreachable / Foreign — Foreign means a
process llamactl did not record is answering on the workload's port).

A ModelHost on another node reports what that node's agent says
(modelHostStatus): Running, Stopped, unknown when the node cannot
confirm the recorded pid, or Unreachable when the node does not answer.

A ModelHost on this node with no runtime state file reads Stopped,
the same verdict describe workload reports.

Each node query (serverStatus for a ModelRun, modelHostStatus for a
ModelHost) has a 10 s deadline: a node that does not answer within
10 s reads Unreachable, and the other rows are not held up.

A row whose node query failed gets a trailing 'unreachable:' line with
the last time its node answered, and its --json row carries lastSeen
(an ISO time, or null when the node never answered) and error. An
error the node itself returned still counts as the node answering.

A ModelHost that binds a non-loopback host gets a trailing 'warning:'
line, and its --json row carries exposedBind (host:port, or null) and
allowExternalBind.

Every --json row also carries managedBy: the llamactl.io/managed-by label
of a ModelHost (the controller that supervises it), or null for an
unlabeled ModelHost and for every ModelRun. Each labeled ModelHost gets
a trailing 'note:' line, because this node's controller does not
reconcile it.

A row whose rel's routing stage (the catalog stage with qualification
pin/applied overrides, #518) is experimental or degraded gets a trailing
'qualification:' line ("experimental" or "degraded"), and its --json row
carries qualificationStage. The stage is read from this node's catalog and
qualification overrides file. A ModelHost's rel is its single hosted
model, as in MCP llamactl.workload.list.
`;

const DESCRIBE_USAGE = `Usage: llamactl describe workload <name> [--json]

Print a workload manifest plus its live status from the target node,
side by side (serverStatus for a ModelRun, modelHostStatus for a
ModelHost).

The live status query has a 10 s deadline: when the node does not
answer within 10 s, LiveStatus (liveStatus in --json) shows the error
instead of the command waiting on the node.

When the workload's rel (a ModelHost's first hosted model) has a routing
stage (the catalog stage with qualification pin/applied overrides, #518)
of experimental or degraded, the text output gets a Qualification: line
and --json carries qualificationStage. The stage is read from this node's
catalog and qualification overrides file.

Usage: llamactl describe node <name> [--json]

Show the node budget rollup for declared workloads on that node.
The budget query has a 10 s deadline: when the node does not answer
within 10 s, describe node prints the error and exits 1.
`;

const DELETE_USAGE = `Usage: llamactl delete workload <name> [--keep-running] [--force]

Stop the server on the target node (unless --keep-running is set) and
remove the manifest file from the workloads directory.
--force removes the manifest even when the node misses the 10 s status deadline (its server may keep running).
`;

export interface NodeBudgetView {
  budget: number;
  /** Absent on payloads from an older agent, which reported no source. */
  budgetSource?: "noderun" | "computed";
  /** Absent on payloads from an older agent, which reported no ratio. */
  safetyMarginRatio?: { value: number; defaulted: boolean };
  /** Absent when nothing is mis-scoped, and on payloads from an older agent. */
  knobScopeWarnings?: string[];
  /** Absent when no invalid NodeRun file matches, and on payloads from an older agent. */
  invalidNodeRunWarnings?: string[];
  /** Absent when the NodeRun makes no knob inert, and on payloads from an older agent. */
  inertKnobWarnings?: string[];
  reserved: number;
  workloads: {
    name: string;
    endpoint: string | null;
    phase: string;
    expectedMemoryGiB: number | null;
  }[];
}

interface WorkloadTestSeams {
  getNodeClientByName?: typeof getNodeClientByName;
  /** #221: deadline in ms for each node query in `get workloads`, `describe workload`, `describe node`, `describe noderun`, `residency status`, the ModelRun status query in `delete`, and `apply (NodeRun)` (default GET_NODE_QUERY_TIMEOUT_MS). */
  nodeQueryTimeoutMs?: number;
  /** #308: clock for the history ages printed by `describe workload`. */
  now?: () => Date;
}

let workloadTestSeams: WorkloadTestSeams = {};

export function __setWorkloadTestSeams(seams: WorkloadTestSeams): void {
  workloadTestSeams = { ...seams };
}

export function __resetWorkloadTestSeams(): void {
  workloadTestSeams = {};
}

function getWorkloadNodeClient(name: string): NodeClient {
  return (workloadTestSeams.getNodeClientByName ?? getNodeClientByName)(name);
}

// #221: same value as DEFAULT_NODE_RPC_QUERY_TIMEOUT_MS in
// packages/remote/src/workload/node-rpc-deadline.ts, which @llamactl/remote does not export.
const GET_NODE_QUERY_TIMEOUT_MS = 10_000;

// #359: distinguishes a deadline miss (the node may still be running the
// server) from a real transport failure, so `delete` can preserve the manifest.
class NodeQueryDeadlineError extends Error {}

// #221: race one node query against a deadline, so a node that never answers
// (suspended laptop, Wi-Fi drop) cannot stall `get workloads`, `describe workload`,
// `describe node`, `describe noderun`, `residency status`, the ModelRun status query in `delete`,
// or `apply (NodeRun)`. On timeout this rejects with NodeQueryDeadlineError; the get/describe callers print its message as
// before, and `delete` preserves the manifest on it unless --force is set.
// The timer is cleared on every path, so it cannot keep the process alive. Shaped like
// queryServerStatusWithTimeout in packages/remote/src/router.ts.
/**
 * #221: the deadline for one node query. The test seam wins; else the kubeconfig
 * node's `rpcTimeouts.queryMs` (resolved through the same `--context` global the
 * dispatcher uses); else GET_NODE_QUERY_TIMEOUT_MS. An unreadable config or an
 * unknown node falls back to the default instead of failing the command.
 */
export function nodeQueryTimeoutMsFor(node: string): number {
  const seamMs = workloadTestSeams.nodeQueryTimeoutMs;
  if (seamMs !== undefined) return seamMs;
  const globals = getGlobals();
  try {
    const cfg = kubecfg.loadConfig(globals.configPath ?? kubecfg.defaultConfigPath());
    const queryMs = kubecfg.resolveNode(cfg, node, globals.contextName ?? undefined).node
      .rpcTimeouts?.queryMs;
    if (queryMs !== undefined) return queryMs;
  } catch {
    // No readable kubeconfig or unknown node: the CLI default bounds the query.
  }
  return GET_NODE_QUERY_TIMEOUT_MS;
}

export async function withNodeQueryDeadline<T>(node: string, query: () => Promise<T>): Promise<T> {
  const timeoutMs = nodeQueryTimeoutMsFor(node);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject): void => {
    timer = setTimeout((): void => {
      reject(
        new NodeQueryDeadlineError(`node '${node}' did not answer within ${String(timeoutMs)} ms`),
      );
    }, timeoutMs);
  });
  try {
    return await Promise.race([query(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Part of #519: the source arrives as a bare wire string (and tRPC output typing
// strips `| undefined` from optional properties), so the render input re-widens
// budgetSource; an unrecognised value renders like an older agent's payload.
type NodeBudgetRenderInput = Omit<NodeBudgetView, "budgetSource"> & { budgetSource?: string };

export function renderNodeBudget(budget: NodeBudgetRenderInput): string {
  const pad = (s: string, w: number): string => (s.length >= w ? s : s + " ".repeat(w - s.length));
  const out: string[] = [];
  const budgetSource =
    budget.budgetSource === "noderun" || budget.budgetSource === "computed"
      ? budget.budgetSource
      : undefined;
  const source = budgetSource
    ? ` (${formatNodeBudgetSource(budgetSource, budget.safetyMarginRatio)})`
    : "";
  out.push(`Budget:   ${budget.reserved.toFixed(1)} / ${budget.budget.toFixed(1)} GiB${source}`);
  for (const warning of budget.knobScopeWarnings ?? []) {
    out.push(`Warning:  ${warning}`);
  }
  for (const warning of budget.invalidNodeRunWarnings ?? []) {
    out.push(`Warning:  ${warning}`);
  }
  // Part of #519: advisory only — the budget above is unchanged and nothing is refused.
  for (const warning of budget.inertKnobWarnings ?? []) {
    out.push(`Warning:  ${warning}`);
  }
  out.push(`Workloads:`);
  if (budget.workloads.length === 0) {
    out.push("  (none)");
  } else {
    const rows = budget.workloads.map((row) => ({
      name: row.name,
      endpoint: row.endpoint ?? "-",
      phase: row.phase.toLowerCase(),
      // eslint-disable-next-line eqeqeq -- Preserve existing CLI/test semantics while clearing strict lint debt.
      memory: row.expectedMemoryGiB == null ? "-" : `${row.expectedMemoryGiB.toFixed(1)} GiB`,
    }));
    const nameW = Math.max(4, ...rows.map((r) => r.name.length));
    const endpointW = Math.max(8, ...rows.map((r) => r.endpoint.length));
    const phaseW = Math.max(5, ...rows.map((r) => r.phase.length));
    for (const row of rows) {
      out.push(
        `  ${pad(row.name, nameW)}  ${pad(row.endpoint, endpointW)}  ${pad(row.phase, phaseW)}  ${row.memory}`,
      );
    }
  }
  if (budget.reserved > budget.budget) {
    out.push(
      `WARNING: budget exceeded (${budget.reserved.toFixed(1)} > ${budget.budget.toFixed(1)} GiB) — applies will require --force`,
    );
  }
  return out.join("\n") + "\n";
}

interface ApplyFlags {
  file: string;
  json: boolean;
  evict: string[];
  force: boolean;
  managed: boolean;
}

function appendEvict(
  draft: { evict: string[] },
  value: string,
  next: number,
): { next: number } | { error: string } {
  if (!value) return { error: "apply: --evict requires a value" };
  draft.evict.push(value);
  return { next };
}

function consumeApplyArg(
  draft: ApplyFlags,
  args: string[],
  i: number,
): { next: number } | { error: string } {
  const arg = required(args[i]);
  if (arg === "-f" || arg === "--file") {
    draft.file = args[i + 1] ?? "";
    return { next: i + 2 };
  }
  if (arg.startsWith("--file=")) {
    draft.file = arg.slice("--file=".length);
    return { next: i + 1 };
  }
  if (arg === "--json") {
    draft.json = true;
    return { next: i + 1 };
  }
  if (arg === "--evict") {
    return appendEvict(draft, args[i + 1] ?? "", i + 2);
  }
  if (arg.startsWith("--evict=")) {
    return appendEvict(draft, arg.slice("--evict=".length), i + 1);
  }
  if (arg === "--force") {
    draft.force = true;
    return { next: i + 1 };
  }
  if (arg === "--managed") {
    draft.managed = true;
    return { next: i + 1 };
  }
  if (arg === "-h" || arg === "--help") return { error: "help" };
  if (arg.startsWith("-")) return { error: `Unknown flag: ${arg}` };
  if (!draft.file) {
    draft.file = arg;
    return { next: i + 1 };
  }
  return { error: `Unexpected extra argument: ${arg}` };
}

function parseApplyFlags(args: string[]): ApplyFlags | { error: string } {
  const draft: ApplyFlags = { file: "", json: false, evict: [], force: false, managed: false };
  let i = 0;
  while (i < args.length) {
    const step = consumeApplyArg(draft, args, i);
    if ("error" in step) return step;
    i = step.next;
  }
  if (!draft.file) return { error: "apply: -f <manifest.yaml> is required" };
  return draft;
}

export function stampApplyAnnotations(
  manifest: workloadSchema.ModelRun | ModelHostManifest,
  flags: Pick<ApplyFlags, "evict" | "force">,
): workloadSchema.ModelRun | ModelHostManifest {
  if (flags.evict.length === 0 && !flags.force) return manifest;
  if (manifest.kind === "ModelHost") {
    // --force never reaches a ModelHost (runApply refuses it by name),
    // so only the eviction annotation is stamped. The ModelHost schema
    // makes annotations optional — create the record when absent. This
    // branch runs on the raw parsed YAML before schema validation, so a
    // present annotations value that is not a plain object (a string, null,
    // an array) is left untouched for the schema to reject rather than
    // spread into a record that would mask it.
    if (flags.evict.length === 0) return manifest;
    const rawAnnotations: unknown = manifest.metadata.annotations;
    const stampable =
      rawAnnotations === undefined ||
      (typeof rawAnnotations === "object" &&
        rawAnnotations !== null &&
        !Array.isArray(rawAnnotations));
    if (!stampable) return manifest;
    manifest.metadata.annotations = {
      ...manifest.metadata.annotations,
      "llamactl.io/evict": flags.evict.join(","),
    };
    return manifest;
  }
  const annotations = manifest.metadata.annotations;
  if (flags.evict.length > 0) {
    annotations["llamactl.io/evict"] = flags.evict.join(",");
  }
  if (flags.force) {
    annotations["llamactl.io/force-admit"] = "true";
  }
  return manifest;
}

export async function runApply(args: string[]): Promise<number> {
  const parsed = parseApplyFlags(args);
  if ("error" in parsed) {
    const stream = parsed.error === "help" ? process.stdout : process.stderr;
    stream.write(APPLY_USAGE);
    return parsed.error === "help" ? 0 : 1;
  }
  const manifestPath = resolvePath(parsed.file);
  if (!existsSync(manifestPath)) {
    process.stderr.write(`apply: file not found: ${manifestPath}\n`);
    return 1;
  }
  const raw = readFileSync(manifestPath, "utf8");
  // Peek at `kind` to route — ModelRun and NodeRun have different
  // schemas + different applier semantics but share the apply CLI.
  let kind: string | undefined;
  try {
    kind = (parseYaml(raw) as { kind?: string } | null)?.kind;
  } catch {
    process.stderr.write(`apply: manifest YAML is not parseable\n`);
    return 1;
  }
  if (parsed.managed) return await applyManagedFromRaw(raw, kind, parsed);
  return await applyLegacyFromRaw(raw, kind, parsed);
}

async function applyLegacyFromRaw(
  raw: string,
  kind: string | undefined,
  parsed: ApplyFlags,
): Promise<number> {
  if (kind === "NodeRun") {
    return await applyNodeRunFromRaw(raw, parsed.json);
  }
  if (hasManagedRuntimeMarker(resolveEnv().LOCAL_AI_RUNTIME_DIR)) {
    process.stderr.write("apply: use --managed with the owner agent for this runtime\n");
    return 1;
  }
  if (kind === "ModelHost") {
    const flagRefusal = modelHostApplyFlagsRefusal(parsed);
    if (flagRefusal !== null) {
      process.stderr.write(flagRefusal);
      return 1;
    }
    return await applyModelHostFromRaw(raw, parsed.json, parsed);
  }
  return await applyModelRunFromRaw(raw, parsed.json, parsed);
}

async function applyManagedFromRaw(
  raw: string,
  kind: string | undefined,
  flags: ApplyFlags,
): Promise<number> {
  try {
    if (flags.force || flags.evict.length > 0) {
      throw new Error("managed apply requires a verified profile transition for replacements");
    }
    const manifest = kind === "ModelHost" ? parseModelHost(raw) : workloadStore.parseWorkload(raw);
    const node = getGlobals().nodeName ?? manifest.spec.node;
    if (node === LOCAL_NODE_ID || node === "all") {
      throw new Error("managed apply requires one named owner agent");
    }
    const result = await getNodeClientByName(node).managedWorkloadApply.mutate({ yaml: raw });
    process.stdout.write(
      flags.json
        ? JSON.stringify(result) + "\n"
        : `${result.action} ${result.name} on ${result.node}\n`,
    );
    return 0;
  } catch (error: unknown) {
    process.stderr.write(`apply: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

// #519: advisory only — this covers inert-knob warnings too. A persisted
// NodeRun whose budget or residency knobs are mis-scoped for this node or whose
// explicit budget makes its ratio inert is surfaced on stderr as
// `apply: warning:` lines before admission, in human and --json mode alike. It
// never refuses, never touches stdout and never changes the exit code.
function writeNodeRunKnobApplyWarnings(node: string): void {
  const nodeRuns = noderunStore.listNodeRuns();
  for (const w of nodeRunKnobScopeWarnings(node, nodeRuns)) {
    process.stderr.write(`apply: warning: ${w}\n`);
  }
  const selected = nodeRuns.find((r) => r.metadata.name === node);
  if (selected === undefined) return;
  for (const w of noderunSchema.nodeRunInertKnobWarnings(selected)) {
    process.stderr.write(`apply: warning: ${w}\n`);
  }
}

// Part of #519: the residency-policy eviction reasons applyOne stamps onto a
// refused apply. Mirrors the MCP and Ops Chat apply_refused mapping so every
// surface names the same reasons.
const APPLY_RESIDENCY_POLICY_EVICT_REASONS: ReadonlySet<string> = new Set([
  "EvictMinResidency",
  "EvictMinResidencyUnknown",
  "EvictCooldown",
  "EvictCooldownUnknown",
]);

// Part of #519: scans the result's conditions in order and returns the first
// residency-policy eviction reason. Covers Applied/"False" when the server
// did not match, and EvictRefused/"False" when the running server already
// matched — evictRefusalResult in packages/remote/src/workload/apply.ts
// writes both.
function residencyPolicyEvictRefusalReason(result: workloadApply.ApplyResult): string | undefined {
  for (const condition of result.statusSection.conditions) {
    if (condition.status !== "False") continue;
    if (
      condition.reason !== undefined &&
      APPLY_RESIDENCY_POLICY_EVICT_REASONS.has(condition.reason)
    ) {
      return condition.reason;
    }
  }
  return undefined;
}

async function applyModelRunFromRaw(
  raw: string,
  json: boolean,
  flags: Pick<ApplyFlags, "evict" | "force">,
): Promise<number> {
  let manifest: workloadSchema.ModelRun;
  try {
    manifest = workloadStore.parseWorkload(raw);
    stampApplyAnnotations(manifest, flags);
  } catch (err) {
    process.stderr.write(`apply: manifest rejected: ${(err as Error).message}\n`);
    return 1;
  }
  if (manifest.spec.enabled && !manifest.spec.gateway) {
    writeNodeRunKnobApplyWarnings(manifest.spec.node);
  }

  let result: workloadApply.ApplyResult;
  try {
    // Resolve the target node against the current kubeconfig so the
    // gateway dispatcher can route sirius/embersynth manifests to the
    // right handler. Non-gateway manifests never touch this path.
    const cfg = kubecfg.loadConfig();
    const ctx = cfg.contexts.find((c) => c.name === cfg.currentContext);
    const cluster = cfg.clusters.find((c) => c.name === ctx?.cluster);
    const lookupNode = (name: string): ClusterNode | undefined =>
      (cluster?.nodes ?? []).find((n) => n.name === name);
    const gatewayDispatch = (
      opts: Parameters<NonNullable<Parameters<typeof workloadApply.applyOne>[3]>>[0],
    ): Promise<workloadApply.ApplyResult | null> =>
      workloadGatewayHandlers.dispatchGatewayApply({
        manifest: opts.manifest,
        getClient: opts.getClient,
        resolveNode: lookupNode,
        ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
      });
    result = await workloadApply.applyOne(
      manifest,
      (name) => getWorkloadNodeClient(name),
      undefined,
      gatewayDispatch,
      {
        resolveNodeIdentity: (n) => lookupNode(n)?.endpoint ?? null,
        getNodeBudgetGiB: nodeRunBudgetLookup(),
        getNodeResidency: nodeRunResidencyLookup(),
      },
    );
  } catch (err) {
    process.stderr.write(`apply: ${(err as Error).message}\n`);
    return 1;
  }
  if (result.error) {
    process.stderr.write(`apply: ${result.error}\n`);
    const reason = workloadApply.admissionRefusalReason(result);
    if (reason !== undefined) {
      process.stderr.write(`apply: admission refused: ${reason}\n`);
    }
    const policyReason = residencyPolicyEvictRefusalReason(result);
    if (policyReason !== undefined) {
      process.stderr.write(`apply: residency policy refused: ${policyReason}\n`);
    }
    return 1;
  }

  const persisted: workloadSchema.ModelRun = {
    ...manifest,
    status: result.statusSection,
  };
  const savedPath = workloadStore.saveWorkload(persisted);
  return renderModelRunApply(manifest, result, savedPath, json);
}

// #518: the detail behind an apply 'qualification:' line, worded the same as
// writeQualificationLine in get/describe output but kept separate so that
// function stays byte-stable.
function qualificationDetail(stage: "experimental" | "degraded"): string {
  return stage === "experimental"
    ? "served only on an exact model pin"
    : "served but ranked behind healthy routes";
}

function writeApplyQualificationLine(stage: "experimental" | "degraded" | undefined): void {
  if (stage === undefined) return;
  process.stdout.write(`  qualification: ${stage} (${qualificationDetail(stage)})\n`);
}

function renderModelRunApplyHuman(
  manifest: workloadSchema.ModelRun,
  result: workloadApply.ApplyResult,
  savedPath: string,
  gatewayIncomplete: boolean,
  stage: "experimental" | "degraded" | undefined,
): void {
  const phase = result.statusSection.phase;
  const conditionMessage = result.statusSection.conditions[0]?.message ?? "";
  const conditionReason = result.statusSection.conditions[0]?.reason ?? "";
  process.stdout.write(
    `${result.action} modelrun/${manifest.metadata.name} on node ${manifest.spec.node}\n`,
  );
  process.stdout.write(`  manifest: ${savedPath}\n`);
  process.stdout.write(`  phase:    ${phase}\n`);
  if (result.statusSection.endpoint) {
    process.stdout.write(`  endpoint: ${result.statusSection.endpoint}\n`);
  }
  if (result.statusSection.serverPid) {
    process.stdout.write(`  pid:      ${String(result.statusSection.serverPid)}\n`);
  }
  writeApplyQualificationLine(stage);
  if (gatewayIncomplete) {
    process.stderr.write(
      `apply: gateway workload did not reach Running (phase=${phase}, reason=${conditionReason}): ${conditionMessage}\n`,
    );
  }
}

// Gateway manifests land as Pending (upstream missing) or Failed
// (reload call didn't succeed). Surface both as a non-zero exit —
// the manifest is persisted either way so the operator can inspect
// it with `llamactl describe workload` but the run itself is
// incomplete. Agent manifests that reach 'started' always produce
// phase=Running here, so the check only fires on gateway paths.
function renderModelRunApply(
  manifest: workloadSchema.ModelRun,
  result: workloadApply.ApplyResult,
  savedPath: string,
  json: boolean,
): number {
  const gatewayIncomplete = manifest.spec.gateway && result.statusSection.phase !== "Running";
  // #518: consumer signal only, keyed exactly as `describe workload` keys the
  // same run — it never touches routing, persistence, files or the exit code.
  const flag = stageFlag(catalogQualificationStages(resolveEnv()), manifest.spec.target.value);
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ action: result.action, path: savedPath, status: result.statusSection, ...flag }, null, 2)}\n`,
    );
  } else {
    renderModelRunApplyHuman(
      manifest,
      result,
      savedPath,
      gatewayIncomplete,
      flag.qualificationStage,
    );
  }
  return gatewayIncomplete ? 1 : 0;
}

async function applyNodeRunFromRaw(raw: string, json: boolean): Promise<number> {
  let manifest: noderunSchema.NodeRun;
  try {
    manifest = noderunStore.parseNodeRun(raw);
  } catch (err) {
    process.stderr.write(`apply: NodeRun manifest rejected: ${(err as Error).message}\n`);
    return 1;
  }
  const knobScope = noderunSchema.nodeRunKnobScopeMismatch(manifest);
  if (knobScope !== null) {
    process.stderr.write(`apply: NodeRun manifest rejected: ${knobScope}\n`);
    return 1;
  }
  // #519: advisory only — an explicit spec.budget.memoryGiB makes
  // spec.residency.safetyMarginRatio inert. Warn in both human and --json mode
  // before the node client is built; never refuses, never changes the exit code.
  const inertWarnings = noderunSchema.nodeRunInertKnobWarnings(manifest);
  for (const w of inertWarnings) {
    process.stderr.write(`apply: warning: ${w}\n`);
  }
  const node = manifest.spec.node;
  const nodeClient = getWorkloadNodeClient(node);
  // #221: bound the two node queries apply makes (infraList, and nodeFacts in
  // the artifact resolver) at the call site, so a node that never answers fails
  // the apply instead of hanging the CLI. tRPC client procedures are function
  // proxies, so this binds each query explicitly rather than wrapping the client
  // by property shape. The mutations stay unbounded, as in the controller's
  // NodeRun pass, so a slow install or activate can still converge.
  const client: noderunApply.NodeRunInfraClient = {
    infraList: { query: () => withNodeQueryDeadline(node, () => nodeClient.infraList.query()) },
    infraInstall: nodeClient.infraInstall,
    infraActivate: nodeClient.infraActivate,
    infraUninstall: nodeClient.infraUninstall,
  };
  const resolveArtifact = makeSpecArtifactResolver({
    client: {
      nodeFacts: { query: () => withNodeQueryDeadline(node, () => nodeClient.nodeFacts.query()) },
    },
  });
  let result: noderunApply.NodeRunApplyResult;
  try {
    result = await noderunApply.applyNodeRun(manifest, {
      client,
      resolveArtifact,
    });
  } catch (err) {
    process.stderr.write(`apply: ${(err as Error).message}\n`);
    return 1;
  }
  const persisted: noderunSchema.NodeRun = { ...manifest, status: result.status };
  const savedPath = noderunStore.saveNodeRun(persisted);
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          actions: result.actions,
          outcomes: result.outcomes,
          status: result.status,
          path: savedPath,
          ...(inertWarnings.length > 0 ? { warnings: inertWarnings } : {}),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(
      `${result.status.phase.toLowerCase()} noderun/${manifest.metadata.name} on node ${manifest.spec.node}\n`,
    );
    process.stdout.write(`  manifest: ${savedPath}\n`);
    renderNodeRunOutcomes(result);
  }
  return result.error ? 1 : 0;
}

function describeNodeRunAction(
  a: noderunApply.NodeRunApplyResult["outcomes"][number]["action"],
): string {
  switch (a.type) {
    case "install":
      return `install ${a.pkg}@${a.version} (${a.reason})`;
    case "activate":
      return `activate ${a.pkg}@${a.version}`;
    case "uninstall-version":
      return `uninstall ${a.pkg}@${a.version} (${a.reason})`;
    case "uninstall-pkg":
      return `uninstall ${a.pkg} (${a.reason})`;
    case "skip":
      return `skip ${a.pkg}@${a.version} (${a.reason})`;
  }
}

function renderNodeRunOutcomes(result: noderunApply.NodeRunApplyResult): void {
  const nonSkip = result.actions.filter((a) => a.type !== "skip");
  if (nonSkip.length === 0) {
    process.stdout.write(`  no changes — every infra entry already at desired version\n`);
    return;
  }
  process.stdout.write(`  actions:\n`);
  for (const outcome of result.outcomes) {
    const tail = outcome.ok ? "" : `  ERROR: ${outcome.error ?? "(unknown)"}`;
    process.stdout.write(`    * ${describeNodeRunAction(outcome.action)}${tail}\n`);
  }
}

// Spawning the engine here would leave it in the caller's cgroup (e.g.
// a desktop-app terminal scope), outside the controller unit's
// OOMScoreAdjust and limits, dying with that scope. When the controller
// owns the workloads dir, validate the spec and let its reconciler do
// the spawn under its own service instead. Returns null when the
// in-process path should run unchanged.
function handoffLocalModelHost(manifest: ModelHostManifest, json: boolean): number | null {
  if (manifest.spec.node !== LOCAL_NODE_ID || !manifest.spec.enabled) return null;
  const workloadsDir = workloadStore.defaultWorkloadsDir();
  const controllerPid = workloadLock.liveLockHolder(workloadsDir);
  if (controllerPid === null) {
    process.stderr.write(
      `apply: no controller is running for ${workloadsDir}; starting modelhost/${manifest.metadata.name} from this process, so the engine stays in this shell's cgroup, outside the controller service's limits\n`,
    );
    return null;
  }
  const engine = ENGINES[manifest.spec.engine];
  const validation = engine.validateSpec(specForEngine(manifest.spec));
  if (!validation.ok) {
    process.stderr.write(`apply: ${validation.error}\n`);
    return 1;
  }
  // #214: persist only a spec the engine accepts; the controller reconciles from this file.
  saveModelHost(manifest);
  const name = manifest.metadata.name;
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        { action: "handed-off", kind: "ModelHost", name, node: LOCAL_NODE_ID, controllerPid },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(
      `modelhost/${name}: handed off to controller pid=${String(controllerPid)}; it starts the engine under its own service on its next reconcile pass ('llamactl get workloads' shows when it is Running)\n`,
    );
  }
  return 0;
}

// #214: on the in-process path (no controller, or a disabled local host),
// validate the engine spec before applyModelHostFromRaw persists it, so a spec
// the engine refuses never replaces the last accepted manifest. Disabled local
// hosts are validated too, as validateModelHostAdmission does before its
// disable branch. Returns null when apply should continue in-process.
function handoffOrRefuseLocalModelHost(manifest: ModelHostManifest, json: boolean): number | null {
  const handedOff = handoffLocalModelHost(manifest, json);
  if (handedOff !== null) return handedOff;
  if (manifest.spec.node !== LOCAL_NODE_ID) return null;
  const engine = ENGINES[manifest.spec.engine];
  const validation = engine.validateSpec(specForEngine(manifest.spec));
  if (validation.ok) return null;
  process.stderr.write(`apply: ${validation.error}\n`);
  return 1;
}

function preserveDisabledModelHostIntent(manifest: ModelHostManifest): void {
  if (!manifest.spec.enabled) saveModelHost(manifest);
}

// DF-02 (#275): --evict is meaningful on a ModelHost apply — the manifest
// may act as an eviction replacement, so it is stamped onto the manifest
// and honoured by the shared eviction pipeline. --force stays
// ModelRun-only: a ModelHost has no force-admit admission path, so it is
// refused by name before anything is stamped or applied.
function modelHostApplyFlagsRefusal(flags: Pick<ApplyFlags, "evict" | "force">): string | null {
  return flags.force ? "apply: --force is not supported for ModelHost manifests\n" : null;
}

// Parse a raw ModelHost YAML document, stamp --evict onto it and validate
// it against the schema. Writes the refusal to stderr and returns null when
// the YAML or the schema rejects it.
function parseModelHostApplyInput(
  raw: string,
  flags: Pick<ApplyFlags, "evict" | "force">,
): ModelHostManifest | null {
  let manifest: unknown;
  try {
    manifest = parseYaml(raw);
  } catch (err) {
    process.stderr.write(
      `apply: ModelHost manifest YAML parse failed: ${(err as Error).message}\n`,
    );
    return null;
  }

  // --evict is legal ModelHost metadata: stamp it onto the raw parsed
  // object before schema validation so the annotation is validated,
  // persisted by the disabled/handoff paths, and sent to applyManifest
  // with the manifest. A manifest whose metadata is not an object is
  // left untouched for the schema to reject.
  const rawMetadata = (manifest as { metadata?: unknown } | null)?.metadata;
  if (flags.evict.length > 0 && typeof rawMetadata === "object" && rawMetadata !== null) {
    stampApplyAnnotations(manifest as ModelHostManifest, flags);
  }

  try {
    return ModelHostManifestSchema.parse(manifest);
  } catch (err) {
    process.stderr.write(`apply: ModelHost manifest rejected: ${(err as Error).message}\n`);
    return null;
  }
}

function writeModelHostStarted(
  outcome: { manifest: ModelHostManifest; pid: number | null; endpoint: string },
  json: boolean,
  flag: { qualificationStage?: "experimental" | "degraded" },
): void {
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          action: "started",
          kind: "ModelHost",
          name: outcome.manifest.metadata.name,
          pid: outcome.pid,
          endpoint: outcome.endpoint,
          ...flag,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  process.stdout.write(
    `modelhost/${outcome.manifest.metadata.name}: ModelHost ready at ${outcome.endpoint}${typeof outcome.pid === "number" ? ` pid=${String(outcome.pid)}` : " pid=remote"}\n`,
  );
  writeApplyQualificationLine(flag.qualificationStage);
}

async function applyModelHostFromRaw(
  raw: string,
  json: boolean,
  flags: Pick<ApplyFlags, "evict" | "force">,
): Promise<number> {
  const parsedHost = parseModelHostApplyInput(raw, flags);
  if (!parsedHost) return 1;

  // #214: refuse an exposed bind before anything is persisted, so a refused
  // manifest never replaces the last accepted desired state. A disabled host
  // is not refused, so an exposed host can still be turned off (same order as
  // applyManifest).
  const bindRefusal = parsedHost.spec.enabled ? modelHostBindRefusal(parsedHost) : null;
  if (bindRefusal !== null) {
    process.stderr.write(`apply: ${bindRefusal}\n`);
    return 1;
  }

  const handedOff = handoffOrRefuseLocalModelHost(parsedHost, json);
  if (handedOff !== null) return handedOff;

  // A failed stop must retain disabled intent. Enabled starts receive the
  // manifest inline and do not need a local pre-save.
  preserveDisabledModelHostIntent(parsedHost);

  if (parsedHost.spec.enabled) {
    writeNodeRunKnobApplyWarnings(parsedHost.spec.node);
  }

  try {
    const outcome = await workloadApply.applyManifest({
      manifest: parsedHost,
      getClient: (name) => getWorkloadNodeClient(name),
      getNodeBudgetGiB: nodeRunBudgetLookup(),
      getNodeResidency: nodeRunResidencyLookup(),
    });
    if (!outcome.ok) {
      process.stderr.write(`apply: ${outcome.error}\n`);
      if (outcome.reason !== undefined) {
        process.stderr.write(`apply: admission refused: ${outcome.reason}\n`);
      }
      return 1;
    }
    if (outcome.kind !== "ModelHost") {
      process.stderr.write(`apply: expected ModelHost outcome, got ${outcome.kind}\n`);
      return 1;
    }
    saveModelHost(outcome.manifest);
    // #518: keyed by the first hosted model rel, exactly as get/describe key a
    // ModelHost. Signal only: routing, state and the exit code are untouched.
    const flag = stageFlag(
      catalogQualificationStages(resolveEnv()),
      outcome.manifest.spec.hostedModels[0]?.rel ?? "",
    );
    writeModelHostStarted(outcome, json, flag);
    return 0;
  } catch (err) {
    process.stderr.write(`apply: ${(err as Error).message}\n`);
    return 1;
  }
}

type WorkloadRow = {
  name: string;
  node: string;
  phase: "Running" | "Stopped" | "Mismatch" | "Unreachable" | "Pending" | "Failed" | "Foreign";
  rel: string;
  endpoint: string | null;
  statePid: number | null;
  listenerPid: number | null;
  gateway: boolean;
  nodeQuery?: NodeQueryOutcome;
};

// #221: internal per-row outcome of one node query, consumed by runGet to
// record contact per node. Never emitted on a row.
interface NodeQueryOutcome {
  answered: boolean;
  error: string | null;
}

// #221: an error carrying a tRPC `data.code` came back from the node itself,
// so the node answered even though this row failed. A deadline miss
// (NodeQueryDeadlineError) or a transport failure has no such code.
function nodeAnsweredDespite(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const data: unknown = (err as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return false;
  return typeof (data as { code?: unknown }).code === "string";
}

async function inspect(manifest: workloadSchema.ModelRun): Promise<WorkloadRow> {
  // Gateway manifests never run a local server on a reachable agent
  // — their phase lives in the persisted status the handler wrote.
  // Probing serverStatus would always return Unreachable because the
  // target node is a gateway (cloud kind, no agent tRPC endpoint).
  if (manifest.spec.gateway) {
    const status = manifest.status;
    const phase = (status?.phase ?? "Pending") as WorkloadRow["phase"];
    return {
      name: manifest.metadata.name,
      node: manifest.spec.node,
      phase,
      rel: manifest.spec.target.value,
      endpoint: status?.endpoint ?? null,
      statePid: null,
      listenerPid: null,
      gateway: true,
    };
  }

  try {
    const client = getWorkloadNodeClient(manifest.spec.node);
    const status = await withNodeQueryDeadline(manifest.spec.node, () =>
      client.serverStatus.query(
        workloadStatusEndpoint.serverStatusQueryInput(
          manifest.metadata.name,
          manifest.spec.endpoint,
        ),
      ),
    );
    const desired = manifest.spec.target.value;
    const running = status.state === "up";
    let phase: WorkloadRow["phase"] = "Stopped";
    // `foreign` first: an endpoint answering under a pid llamactl did not
    // record is a squatter — the proxy already dropped the route, so
    // Running (or even Mismatch) would misreport who owns the port.
    if (status.foreign) phase = "Foreign";
    else if (running && status.rel === desired) phase = "Running";
    else if (running && status.rel !== desired) phase = "Mismatch";
    return {
      name: manifest.metadata.name,
      node: manifest.spec.node,
      phase,
      rel: desired,
      endpoint: status.endpoint,
      statePid: status.pid,
      listenerPid: status.listenerPid ?? null,
      gateway: false,
      nodeQuery: { answered: true, error: null },
    };
  } catch (err) {
    const message = sanitizeContactError(err instanceof Error ? err.message : String(err));
    return {
      name: manifest.metadata.name,
      node: manifest.spec.node,
      phase: "Unreachable",
      rel: manifest.spec.target.value,
      endpoint: null,
      statePid: null,
      listenerPid: null,
      gateway: false,
      nodeQuery: { answered: nodeAnsweredDespite(err), error: message },
    };
  }
}

export function modelHostExposedBind(manifest: ModelHostManifest): string | null {
  const host = modelHostExternalBindHost(manifest.spec);
  if (host === null) return null;
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${h}:${String(manifest.spec.endpoint.port)}`;
}

type ModelHostLive = {
  phase: WorkloadRow["phase"] | "unknown";
  endpoint: string | null;
  statePid: number | null;
  listenerPid: number | null;
  nodeQuery?: NodeQueryOutcome;
};

async function inspectLocalModelHost(manifest: ModelHostManifest): Promise<ModelHostLive> {
  const state = readModelHostState({ name: manifest.metadata.name });
  const endpoint = state ? formatEndpoint(state.host, state.port) : null;
  // #307: no state file on this node reads Stopped, the verdict describe gets
  // from statusModelHost. Every branch below overwrites it when a state file exists.
  let phase: ModelHostLive["phase"] = "Stopped";
  let statePid: number | null = null;
  let listenerPid: number | null = null;
  if (state) {
    statePid = isRecordedPidAlive(
      modelhostPidFile(resolveEnv(), { name: manifest.metadata.name }),
      state.pid,
    )
      ? state.pid
      : null;
    // A reachable endpoint is only proof that *something* answers —
    // compare the pid holding the port against the recorded live
    // pid so a foreign squatter can't read as Running while
    // listLocalRoutes has already dropped the route.
    const ownership = await probeEndpointOwnership(state.host, state.port);
    listenerPid = ownership.listenerPid;
    if (!ownership.reachable) {
      phase = "Unreachable";
    } else if (statePid === null || (listenerPid !== null && listenerPid !== statePid)) {
      phase = "Foreign";
    } else {
      phase = "Running";
    }
  }
  return { phase, endpoint, statePid, listenerPid };
}

// #307: a remote ModelHost's state file lives on its own node, so ask that
// node's agent (as describe does) instead of reading this host's runtime dir.
async function inspectRemoteModelHost(manifest: ModelHostManifest): Promise<ModelHostLive> {
  const endpoint = formatEndpoint(manifest.spec.endpoint.host, manifest.spec.endpoint.port);
  try {
    const client = getWorkloadNodeClient(manifest.spec.node);
    const status = await withNodeQueryDeadline(manifest.spec.node, () =>
      client.modelHostStatus.query({ workload: manifest.metadata.name }),
    );
    if (status.state === "Running") {
      return {
        phase: "Running",
        endpoint,
        statePid: status.pid ?? null,
        listenerPid: null,
        nodeQuery: { answered: true, error: null },
      };
    }
    const phase = status.identityUnknown === true ? "unknown" : "Stopped";
    return {
      phase,
      endpoint,
      statePid: null,
      listenerPid: null,
      nodeQuery: { answered: true, error: null },
    };
  } catch (err) {
    const message = sanitizeContactError(err instanceof Error ? err.message : String(err));
    return {
      phase: "Unreachable",
      endpoint,
      statePid: null,
      listenerPid: null,
      nodeQuery: { answered: nodeAnsweredDespite(err), error: message },
    };
  }
}

// #221: internal row shape for a ModelHost before contact fields land;
// nodeQuery is stripped before the row is emitted.
interface GetHostRow {
  kind: "modelhost";
  name: string;
  node: string;
  phase: ModelHostLive["phase"];
  rel: string;
  endpoint: string | null;
  statePid: number | null;
  listenerPid: number | null;
  gateway: false;
  exposedBind: string | null;
  allowExternalBind: boolean;
  managedBy: string | null;
  nodeQuery?: NodeQueryOutcome | undefined;
  qualificationStage?: "experimental" | "degraded";
}

// Mirrors MCP withQualificationStage (#1081): consumer signal only,
// never changes routing, row order, or the exit code.
function stageFlag(
  stages: ReadonlyMap<string, string>,
  rel: string,
): { qualificationStage?: "experimental" | "degraded" } {
  const stage = stages.get(rel);
  return stage === "experimental" || stage === "degraded" ? { qualificationStage: stage } : {};
}

export async function runGet(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  let json = false;
  for (const arg of rest) {
    if (arg === "--json") json = true;
    else if (arg === "-h" || arg === "--help") {
      process.stdout.write(GET_USAGE);
      return 0;
    } else {
      process.stderr.write(`get: unknown argument ${arg}\n`);
      return 1;
    }
  }
  if (sub === "noderuns" || sub === "noderun") {
    return await runGetNodeRuns(json);
  }
  if (sub !== "workloads" && sub !== "workload") {
    process.stderr.write(GET_USAGE);
    return 1;
  }

  const manifests = workloadStore.listWorkloads();
  const modelHosts = listModelHosts();
  const stages = catalogQualificationStages(resolveEnv());
  const runRows = (await Promise.all(manifests.map(inspect))).map((row) => ({
    ...row,
    kind: "modelrun" as const,
    managedBy: null,
    ...stageFlag(stages, row.rel),
  }));
  const hostRows = await Promise.all(
    modelHosts.map(async (manifest): Promise<GetHostRow> => {
      const live =
        manifest.spec.node === LOCAL_NODE_ID
          ? await inspectLocalModelHost(manifest)
          : await inspectRemoteModelHost(manifest);
      return {
        kind: "modelhost",
        name: manifest.metadata.name,
        node: manifest.spec.node,
        phase: live.phase,
        rel: manifest.spec.hostedModels.map((m) => m.rel).join(", "),
        endpoint: live.endpoint,
        statePid: live.statePid,
        listenerPid: live.listenerPid,
        gateway: false,
        exposedBind: modelHostExposedBind(manifest),
        allowExternalBind: manifest.spec.allowExternalBind === true,
        managedBy: externalManagerOf(manifest),
        nodeQuery: live.nodeQuery,
        ...stageFlag(stages, manifest.spec.hostedModels[0]?.rel ?? ""),
      };
    }),
  );
  const allRows = [...runRows, ...hostRows];
  const now = (workloadTestSeams.now ?? ((): Date => new Date()))();
  const lastSeenByNode = recordRunContacts(allRows, now, contactClusterName());
  const rows = allRows.map((row) => {
    const { nodeQuery, ...base } = row;
    const error = nodeQuery?.error ?? null;
    if (error === null) return base;
    return { ...base, lastSeen: lastSeenByNode.get(row.node) ?? null, error };
  });
  if (json) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return 0;
  }
  if (rows.length === 0) {
    process.stdout.write("No workloads registered.\n");
    return 0;
  }
  const pad = (s: string, w: number): string => (s.length >= w ? s : s + " ".repeat(w - s.length));
  const nameW = Math.max(4, ...rows.map((r) => r.name.length));
  const nodeW = Math.max(4, ...rows.map((r) => r.node.length));
  const phaseW = Math.max(5, ...rows.map((r) => r.phase.length));
  const kindW = 9;
  process.stdout.write(
    `${pad("NAME", nameW)}  ${pad("NODE", nodeW)}  ${pad("KIND", kindW)}  ${pad("PHASE", phaseW)}  REL\n`,
  );
  for (const r of rows) {
    process.stdout.write(
      `${pad(r.name, nameW)}  ${pad(r.node, nodeW)}  ${pad(r.kind, kindW)}  ${pad(r.phase, phaseW)}  ${r.rel}\n`,
    );
  }
  writeExternalBindWarnings(rows);
  writeManagedByNotes(rows);
  writeUnreachableNotes(rows);
  writeQualificationNotes(rows);
  return 0;
}

// #221: the cluster of the context node clients resolve against (the
// `--context` global, else current-context), which keys the contact records.
// null when no kubeconfig resolves: contact is then neither read nor stored.
function contactClusterName(): string | null {
  const globals = getGlobals();
  try {
    const cfg = kubecfg.loadConfig(globals.configPath ?? kubecfg.defaultConfigPath());
    const ctxName = globals.contextName ?? cfg.currentContext;
    return cfg.contexts.find((c) => c.name === ctxName)?.cluster ?? null;
  } catch {
    return null;
  }
}

// #221: record, once per node per run, whether the node answered this run. A
// node that answered anywhere in the run is contactable; otherwise the first
// unanswered row's error is stored with the time it was observed, keeping the
// last-answered time from any earlier run. Returns the lastSeen each row
// should report: this run's time when answered, else the prior record's.
function recordRunContacts(
  rows: readonly { node: string; nodeQuery?: NodeQueryOutcome | undefined }[],
  now: Date,
  cluster: string | null,
): Map<string, string | null> {
  const lastSeenByNode = new Map<string, string | null>();
  for (const [node, outcome] of collectNodeOutcomes(rows)) {
    lastSeenByNode.set(node, recordNodeOutcome(cluster, node, outcome, now));
  }
  return lastSeenByNode;
}

interface NodeRunOutcome {
  answered: boolean;
  firstError: string | null;
}

// #221: fold each node's rows into one outcome: answered when any row
// answered, else the error of the first row that failed.
function collectNodeOutcomes(
  rows: readonly { node: string; nodeQuery?: NodeQueryOutcome | undefined }[],
): Map<string, NodeRunOutcome> {
  const outcomes = new Map<string, NodeRunOutcome>();
  for (const row of rows) {
    if (row.nodeQuery === undefined) continue;
    const existing = outcomes.get(row.node);
    if (existing === undefined) {
      outcomes.set(row.node, {
        answered: row.nodeQuery.answered,
        firstError: row.nodeQuery.error,
      });
    } else if (row.nodeQuery.answered) {
      existing.answered = true;
    } else {
      existing.firstError ??= row.nodeQuery.error;
    }
  }
  return outcomes;
}

// #221: persist one node's outcome under its cluster (skipped when no cluster
// resolves) and return the lastSeen its rows report.
function recordNodeOutcome(
  cluster: string | null,
  node: string,
  outcome: NodeRunOutcome,
  now: Date,
): string | null {
  if (outcome.answered) {
    if (cluster !== null) recordNodeAnswered(cluster, node, now);
    return now.toISOString();
  }
  if (cluster === null) return null;
  const prior = readNodeContact(cluster, node);
  recordNodeFailed(cluster, node, outcome.firstError ?? "", now);
  return prior?.lastSeen ?? null;
}

function writeExternalBindWarnings(
  rows: readonly {
    kind: string;
    name: string;
    exposedBind?: string | null;
    allowExternalBind?: boolean;
  }[],
): void {
  for (const r of rows) {
    if (r.kind !== "modelhost" || r.exposedBind === null || r.exposedBind === undefined) continue;
    const suffix = r.allowExternalBind
      ? " (spec.allowExternalBind: true)"
      : "; spec.allowExternalBind is not true, so its next start is refused";
    process.stdout.write(
      `warning: modelhost/${r.name} binds an unauthenticated engine to ${r.exposedBind}${suffix}\n`,
    );
  }
}

// #223: name the controller that supervises each externally managed ModelHost,
// on its own line so the table columns stay unchanged for scripts that parse them.
function writeManagedByNotes(
  rows: readonly { kind: string; name: string; managedBy: string | null }[],
): void {
  for (const r of rows) {
    if (r.kind !== "modelhost" || r.managedBy === null) continue;
    process.stdout.write(
      `note: modelhost/${r.name} is managed by ${r.managedBy} (${MANAGED_BY_LABEL}); this controller does not reconcile it\n`,
    );
  }
}

// #221: name each row whose node query failed, with the last time its node
// answered, on its own line so the table columns stay unchanged.
function writeUnreachableNotes(
  rows: readonly {
    kind: string;
    name: string;
    node: string;
    error?: string;
    lastSeen?: string | null;
  }[],
): void {
  for (const r of rows) {
    if (r.error === undefined) continue;
    process.stdout.write(
      `unreachable: ${r.kind}/${r.name} on node ${r.node}, last answered ${r.lastSeen ?? "never"}: ${r.error}\n`,
    );
  }
}

// #518: print qualification notes for rows whose rel's routing stage is
// experimental or degraded, after the unreachable notes so the order
// stays writeExternalBindWarnings < writeManagedByNotes < writeUnreachableNotes < writeQualificationNotes.
function writeQualificationNotes(
  rows: readonly {
    kind: string;
    name: string;
    qualificationStage?: "experimental" | "degraded";
  }[],
): void {
  for (const r of rows) {
    if (r.qualificationStage === undefined) continue;
    if (r.qualificationStage === "experimental") {
      process.stdout.write(
        `qualification: ${r.kind}/${r.name} is experimental (served only on an exact model pin)\n`,
      );
    } else {
      process.stdout.write(
        `qualification: ${r.kind}/${r.name} is degraded (served but ranked behind healthy routes)\n`,
      );
    }
  }
}

function parseDescribeArgs(rest: string[]): { json: boolean } | { exit: number } {
  let json = false;
  for (const arg of rest) {
    if (arg === "--json") json = true;
    else if (arg === "-h" || arg === "--help") {
      process.stdout.write(DESCRIBE_USAGE);
      return { exit: 0 };
    } else {
      process.stderr.write(`describe: unknown argument ${arg}\n`);
      return { exit: 1 };
    }
  }
  return { json };
}

function writeLiveStatus(liveStatus: unknown): void {
  process.stdout.write(
    `LiveStatus: ${JSON.stringify(liveStatus, null, 2).replaceAll("\n", "\n            ")}\n`,
  );
}

function writeQualificationLine(stage: "experimental" | "degraded" | undefined): void {
  if (stage === undefined) return;
  const detail =
    stage === "experimental"
      ? "served only on an exact model pin"
      : "served but ranked behind healthy routes";
  process.stdout.write(`Qualification: ${stage} (${detail})\n`);
}

/** The persistent ModelHost conditions, one block per condition. */
export function formatHostRuntime(runtime: ModelHostRuntimeStatus): string {
  const lines: string[] = [];
  const restartTail = runtime.lastRestartAt
    ? ` (last ${runtime.lastRestartAt}, ${runtime.lastRestartReason ?? "unknown"})`
    : "";
  lines.push(`Restarts:   ${String(runtime.restarts)}${restartTail}`);
  if (runtime.conditions.length === 0) return `${lines.join("\n")}\n`;
  lines.push("Conditions:");
  for (const c of runtime.conditions) {
    lines.push(
      `  ${c.type}=${c.status} ${c.reason} x${String(c.count)} first ${c.firstSeen} last ${c.lastSeen}`,
      `    ${c.message}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Coarse age of a timestamp, newest-first buckets: s / m / h / d. */
export function formatAge(ms: number): string {
  const clamped = ms < 0 ? 0 : ms;
  const s = Math.floor(clamped / 1000);
  if (s < 60) return `${String(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m)}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${String(h)}h`;
  return `${String(Math.floor(h / 24))}d`;
}

function newestRuntimeTimestamp(runtime: ModelHostRuntimeStatus | undefined): string | null {
  if (runtime === undefined) return null;
  let newest: string | null = null;
  let newestMs = Number.NEGATIVE_INFINITY;
  const consider = (ts: string | null | undefined): void => {
    if (typeof ts !== "string") return;
    const ms = Date.parse(ts);
    if (Number.isNaN(ms)) return;
    if (ms > newestMs) {
      newestMs = ms;
      newest = ts;
    }
  };
  consider(runtime.lastRestartAt);
  for (const c of runtime.conditions) consider(c.lastSeen);
  return newest;
}

function runtimeAge(runtime: ModelHostRuntimeStatus | undefined, nowMs: number): string | null {
  const newest = newestRuntimeTimestamp(runtime);
  return newest === null ? null : `newest ${newest}, ${formatAge(nowMs - Date.parse(newest))} ago`;
}

function indentBlock(block: string): string {
  return block
    .split("\n")
    .map((line) => (line === "" ? line : `  ${line}`))
    .join("\n");
}

function updatedTail(updatedAt: string, nowMs: number): string {
  const ms = Date.parse(updatedAt);
  return Number.isNaN(ms)
    ? `updated ${updatedAt}`
    : `updated ${updatedAt}, ${formatAge(nowMs - ms)} ago`;
}

/** #308: print restart/condition history with its source and age. A remote
 *  host's controller-side history comes first; the node's own sidecar follows,
 *  indented and labelled, since this controller did not write it. */
function writeHostHistory(
  manifest: ModelHostManifest,
  runtime: ModelHostRuntimeStatus | undefined,
  nowMs: number,
): void {
  const { node } = manifest.spec;
  const tail = (): string => runtimeAge(runtime, nowMs) ?? "no entries";
  if (node === LOCAL_NODE_ID) {
    if (runtime === undefined) return;
    process.stdout.write(`Source:     modelhost.conditions.json on local (${tail()})\n`);
    process.stdout.write(formatHostRuntime(runtime));
    return;
  }
  const history = readControllerHostHistory(defaultModelHostDir(), node, manifest.metadata.name);
  if (history === null) {
    process.stdout.write(`Source:     controller history (none recorded)\n`);
  } else {
    process.stdout.write(
      `Source:     controller history (${updatedTail(history.updatedAt, nowMs)})\n`,
    );
    process.stdout.write(formatHostRuntime(history));
  }
  if (runtime === undefined) return;
  process.stdout.write(
    `NodeHistory: modelhost.conditions.json on ${node} (${tail()}; not written by this controller)\n`,
  );
  process.stdout.write(indentBlock(formatHostRuntime(runtime)));
}

/**
 * One-line read-out of the durable idle hold (#519), or null when the manifest
 * carries none. A disabled manifest gets the inactive form because the
 * reconciler ignores the hold while the workload is disabled, so nothing keeps
 * it down beyond `enabled: false`.
 */
export function formatIdleHoldLine(manifest: {
  metadata: { name: string; annotations?: Record<string, string> | undefined };
  spec: { enabled?: boolean | undefined };
}): string | null {
  const at = manifest.metadata.annotations?.[workloadReconciler.IDLE_EVICTED_AT_ANNOTATION];
  if (at === undefined) return null;
  const lead = `IdleHold:   idle-evicted at ${at} via ${workloadReconciler.IDLE_EVICTED_AT_ANNOTATION}; `;
  if (manifest.spec.enabled === false) {
    return `${lead}inactive while the workload is disabled\n`;
  }
  return `${lead}the controller keeps it down until llamactl residency release-idle ${manifest.metadata.name}\n`;
}

async function runDescribeModelHost(manifest: ModelHostManifest, json: boolean): Promise<number> {
  const { spec } = manifest;
  const flag = stageFlag(catalogQualificationStages(resolveEnv()), spec.hostedModels[0]?.rel ?? "");
  const nowMs = (workloadTestSeams.now ?? ((): Date => new Date()))().getTime();
  let liveStatus: unknown = null;
  let runtime: ModelHostRuntimeStatus | undefined;
  try {
    const client = getWorkloadNodeClient(spec.node);
    const status = await withNodeQueryDeadline(spec.node, () =>
      client.modelHostStatus.query({ workload: manifest.metadata.name }),
    );
    liveStatus = status;
    runtime = status.runtime;
  } catch (err) {
    liveStatus = { error: (err as Error).message };
  }
  const remote = spec.node !== LOCAL_NODE_ID;
  if (json) {
    const controllerHistory = remote
      ? readControllerHostHistory(defaultModelHostDir(), spec.node, manifest.metadata.name)
      : null;
    const payload = remote
      ? { manifest, liveStatus, controllerHistory, ...flag }
      : { manifest, liveStatus, ...flag };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }
  const models = spec.hostedModels
    .map((m) => (m.lora_path ? `${m.rel} (lora: ${m.lora_path})` : m.rel))
    .join(", ");
  process.stdout.write(`Name:       ${manifest.metadata.name}\n`);
  process.stdout.write(`Kind:       ModelHost\n`);
  process.stdout.write(`Node:       ${spec.node}\n`);
  process.stdout.write(`Engine:     ${spec.engine}\n`);
  process.stdout.write(`Binary:     ${spec.binary}\n`);
  process.stdout.write(`Models:     ${models}\n`);
  process.stdout.write(`Endpoint:   ${spec.endpoint.host}:${String(spec.endpoint.port)}\n`);
  process.stdout.write(`Enabled:    ${String(spec.enabled)}\n`);
  process.stdout.write(`ExtraArgs:  ${spec.extraArgs.join(" ") || "(none)"}\n`);
  process.stdout.write(`RestartPolicy: ${spec.restartPolicy}\n`);
  const idleHold = formatIdleHoldLine(manifest);
  if (idleHold !== null) process.stdout.write(idleHold);
  writeQualificationLine(flag.qualificationStage);
  writeHostHistory(manifest, runtime, nowMs);
  writeLiveStatus(liveStatus);
  return 0;
}

async function runDescribeWorkload(name: string, json: boolean): Promise<number> {
  let manifest: workloadSchema.ModelRun | ModelHostManifest;
  try {
    manifest = workloadStore.loadWorkloadByNameAny(name);
  } catch (err) {
    process.stderr.write(`describe: ${(err as Error).message}\n`);
    return 1;
  }
  if (manifest.kind === "ModelHost") {
    return await runDescribeModelHost(manifest, json);
  }
  const flag = stageFlag(catalogQualificationStages(resolveEnv()), manifest.spec.target.value);
  let liveStatus: unknown = null;
  try {
    const client = getWorkloadNodeClient(manifest.spec.node);
    liveStatus = await withNodeQueryDeadline(manifest.spec.node, () =>
      client.serverStatus.query(
        workloadStatusEndpoint.serverStatusQueryInput(
          manifest.metadata.name,
          manifest.spec.endpoint,
        ),
      ),
    );
  } catch (err) {
    liveStatus = { error: (err as Error).message };
  }
  if (json) {
    process.stdout.write(`${JSON.stringify({ manifest, liveStatus, ...flag }, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`Name:       ${manifest.metadata.name}\n`);
  process.stdout.write(`Node:       ${manifest.spec.node}\n`);
  process.stdout.write(`Target:     ${manifest.spec.target.kind}:${manifest.spec.target.value}\n`);
  process.stdout.write(`ExtraArgs:  ${manifest.spec.extraArgs.join(" ") || "(none)"}\n`);
  process.stdout.write(`RestartPolicy: ${manifest.spec.restartPolicy}\n`);
  const idleHold = formatIdleHoldLine(manifest);
  if (idleHold !== null) process.stdout.write(idleHold);
  writeQualificationLine(flag.qualificationStage);
  if (manifest.status) {
    process.stdout.write(
      `Status:     phase=${manifest.status.phase} endpoint=${manifest.status.endpoint ?? "none"} pid=${String(manifest.status.serverPid ?? "none")} since=${manifest.status.lastTransitionTime}\n`,
    );
  }
  writeLiveStatus(liveStatus);
  return 0;
}

export async function runDescribe(args: string[]): Promise<number> {
  const [kind, name, ...rest] = args;
  const parsed = parseDescribeArgs(rest);
  if ("exit" in parsed) return parsed.exit;
  const { json } = parsed;
  if ((kind === "noderun" || kind === "noderuns") && name) {
    return await runDescribeNodeRun(name, json);
  }
  if (kind === "node" && name) {
    return await runDescribeNode(name, json);
  }
  if (kind !== "workload" && kind !== "workloads") {
    process.stderr.write(DESCRIBE_USAGE);
    return 1;
  }
  if (!name) {
    process.stderr.write(DESCRIBE_USAGE);
    return 1;
  }
  return await runDescribeWorkload(name, json);
}

async function runDescribeNode(name: string, json: boolean): Promise<number> {
  try {
    const client = getWorkloadNodeClient(name);
    const budget = await withNodeQueryDeadline(name, () => client.nodeBudget.query({ node: name }));
    if (json) {
      process.stdout.write(`${JSON.stringify(budget, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(renderNodeBudget(budget));
    return 0;
  } catch (err) {
    process.stderr.write(`describe: ${(err as Error).message}\n`);
    return 1;
  }
}

function parseDeleteArgs(
  rest: string[],
): { keepRunning: boolean; force: boolean } | { exit: number } {
  let keepRunning = false;
  let force = false;
  for (const arg of rest) {
    if (arg === "--keep-running") keepRunning = true;
    else if (arg === "--force") force = true;
    else if (arg === "-h" || arg === "--help") {
      process.stdout.write(DELETE_USAGE);
      return { exit: 0 };
    } else {
      process.stderr.write(`delete: unknown argument ${arg}\n`);
      return { exit: 1 };
    }
  }
  return { keepRunning, force };
}

function deleteNodeRunByName(name: string): number {
  const removed = noderunStore.deleteNodeRun(name);
  if (!removed) {
    process.stderr.write(`delete: noderun ${name} not found\n`);
    return 1;
  }
  process.stdout.write(`deleted noderun/${name}\n`);
  return 0;
}

/**
 * True when deletion may proceed; false when the remote REFUSED the stop —
 * the recorded pid's identity is unverifiable, so removing the manifest and
 * runtime state would orphan a process nobody could find later.
 */
async function stopModelHostBeforeDelete(manifest: ModelHostManifest): Promise<boolean> {
  try {
    const client = getWorkloadNodeClient(manifest.spec.node);
    const outcome = (await client.modelHostStop.mutate({
      workload: manifest.metadata.name,
    })) as { ok?: unknown; error?: unknown } | null;
    if (outcome !== null && outcome.ok === false) {
      const reason = typeof outcome.error === "string" ? outcome.error : "stop refused";
      process.stderr.write(
        `delete: node ${manifest.spec.node} refused to stop (${reason}); manifest and runtime state preserved\n`,
      );
      return false;
    }
    process.stdout.write(`stopped modelhost on node ${manifest.spec.node}\n`);
  } catch (err) {
    process.stderr.write(
      `warning: failed to reach node ${manifest.spec.node}: ${(err as Error).message}\n`,
    );
  }
  rmSync(workloadRuntimeDir(resolveEnv(), { name: manifest.metadata.name }), {
    recursive: true,
    force: true,
  });
  return true;
}

async function deleteModelHost(
  manifest: ModelHostManifest,
  name: string,
  keepRunning: boolean,
): Promise<number> {
  if (!keepRunning && !(await stopModelHostBeforeDelete(manifest))) {
    return 1;
  }
  // #308: deleteWorkload also drops the controller's mirror of this host's
  // history, so a re-apply of the same name starts from a clean slate on
  // every delete path (CLI, tRPC, MCP).
  const ok = workloadStore.deleteWorkload(name);
  if (!ok) {
    process.stderr.write(`delete: workload '${name}' not found in store\n`);
    return 1;
  }
  process.stdout.write(`deleted modelhost/${name}\n`);
  return 0;
}

function modelRunStopRefusalLine(node: string, refused: unknown): string {
  if (refused !== null && typeof refused === "object") {
    const r = refused as { reason?: unknown; active?: unknown };
    if (typeof r.reason === "string") {
      const ids = Array.isArray(r.active)
        ? r.active.filter((x): x is string => typeof x === "string")
        : [];
      return `delete: node ${node} refused to stop (${r.reason}${ids.length > 0 ? `: ${ids.join(", ")}` : ""}); manifest preserved\n`;
    }
  }
  return `delete: node ${node} refused to stop (pid identity unverifiable); manifest preserved\n`;
}

async function stopModelRunServer(
  manifest: workloadSchema.ModelRun,
  force: boolean,
): Promise<boolean> {
  try {
    const client = getWorkloadNodeClient(manifest.spec.node);
    const status = await withNodeQueryDeadline(manifest.spec.node, () =>
      client.serverStatus.query(
        workloadStatusEndpoint.serverStatusQueryInput(
          manifest.metadata.name,
          manifest.spec.endpoint,
        ),
      ),
    );
    // Only stop the server if the running rel matches this workload's
    // target. If something else is running there (perhaps another
    // workload was applied on top), leave it alone.
    if (status.state === "up" && status.rel === manifest.spec.target.value) {
      const outcome = (await client.serverStop.mutate({
        workload: manifest.metadata.name,
        graceSeconds: 5,
      })) as { stopped?: unknown; refused?: unknown } | null;
      // A refused stop keeps the manifest: the refusal is either an
      // unverifiable pid identity or a residency stop-fence refusal (leases,
      // drain or bound sessions, #520), and deleting would orphan it.
      if (outcome !== null && outcome.stopped === false) {
        process.stderr.write(modelRunStopRefusalLine(manifest.spec.node, outcome.refused));
        return false;
      }
      process.stdout.write(`stopped server on node ${manifest.spec.node}\n`);
    } else if (status.state === "up") {
      process.stdout.write(
        `skipped stop: node ${manifest.spec.node} is running a different rel (${status.rel ?? "unknown"})\n`,
      );
    }
  } catch (err) {
    // #359: a missed deadline means the node might still be running the server,
    // so without --force the manifest must survive for a retryable delete.
    if (err instanceof NodeQueryDeadlineError && !force) {
      process.stderr.write(
        `delete: node ${manifest.spec.node} did not answer the status query in time (${err.message}); manifest preserved. Retry, or pass --force to delete anyway (its server may keep running).\n`,
      );
      return false;
    }
    process.stderr.write(
      `warning: failed to reach node ${manifest.spec.node}: ${(err as Error).message}\n`,
    );
  }
  return true;
}

// Stop rpc-server workers in reverse order. Best-effort — we still
// want to remove the manifest even if a worker node is unreachable.
async function stopModelRunWorkers(manifest: workloadSchema.ModelRun): Promise<void> {
  for (const worker of [...manifest.spec.workers].reverse()) {
    try {
      const wc = getWorkloadNodeClient(worker.node);
      await wc.rpcServerStop.mutate({ graceSeconds: 3 });
      process.stdout.write(`stopped rpc-server on worker ${worker.node}\n`);
    } catch (err) {
      process.stderr.write(
        `warning: failed to stop rpc-server on ${worker.node}: ${(err as Error).message}\n`,
      );
    }
  }
}

async function deleteModelRun(
  manifest: workloadSchema.ModelRun,
  name: string,
  keepRunning: boolean,
  force: boolean,
): Promise<number> {
  if (!keepRunning) {
    if (!(await stopModelRunServer(manifest, force))) return 1;
    await stopModelRunWorkers(manifest);
  }
  const ok = workloadStore.deleteWorkload(name);
  if (!ok) {
    process.stderr.write(`delete: workload '${name}' not found in store\n`);
    return 1;
  }
  process.stdout.write(`deleted modelrun/${name}\n`);
  return 0;
}

export async function runDelete(args: string[]): Promise<number> {
  const [kind, name, ...rest] = args;
  const parsed = parseDeleteArgs(rest);
  if ("exit" in parsed) return parsed.exit;
  if ((kind === "noderun" || kind === "noderuns") && name) {
    return deleteNodeRunByName(name);
  }
  if (kind !== "workload" && kind !== "workloads") {
    process.stderr.write(DELETE_USAGE);
    return 1;
  }
  if (!name) {
    process.stderr.write(DELETE_USAGE);
    return 1;
  }
  if (hasManagedRuntimeMarker(resolveEnv().LOCAL_AI_RUNTIME_DIR)) {
    process.stderr.write("delete: ManagedWorkloadRetirementRequired\n");
    return 1;
  }
  let manifest: workloadSchema.ModelRun | ModelHostManifest;
  try {
    manifest = workloadStore.loadWorkloadByNameAny(name);
  } catch (err) {
    process.stderr.write(`delete: ${(err as Error).message}\n`);
    return 1;
  }
  if (manifest.kind === "ModelHost") {
    return await deleteModelHost(manifest, name, parsed.keepRunning);
  }
  return await deleteModelRun(manifest, name, parsed.keepRunning, parsed.force);
}

// ---- NodeRun handlers --------------------------------------------

// eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
async function runGetNodeRuns(json: boolean): Promise<number> {
  const manifests = noderunStore.listNodeRuns();
  if (json) {
    process.stdout.write(`${JSON.stringify(manifests, null, 2)}\n`);
    return 0;
  }
  // Part of #519: advisory shadowed and invalid file lines, collected before
  // the early return so an unreadable listing never throws or changes exit code.
  const fileWarnings: string[] = [];
  try {
    fileWarnings.push(
      ...noderunStore.listShadowedNodeRuns().map((s) => noderunStore.shadowedNodeRunWarning(s)),
      ...noderunStore.listInvalidNodeRuns().map((e) => noderunStore.invalidNodeRunWarning(e)),
    );
  } catch {
    fileWarnings.length = 0;
  }
  if (manifests.length === 0) {
    process.stdout.write("No NodeRuns registered.\n");
    for (const w of fileWarnings) {
      process.stdout.write(`warning: ${w}\n`);
    }
    return 0;
  }
  const pad = (s: string, w: number): string => (s.length >= w ? s : s + " ".repeat(w - s.length));
  const rows = manifests.map((m) => ({
    name: m.metadata.name,
    node: m.spec.node,
    phase: m.status?.phase ?? "Pending",
    infra: m.spec.infra.map((i) => `${i.pkg}@${i.version}`).join(","),
  }));
  const nameW = Math.max(4, ...rows.map((r) => r.name.length));
  const nodeW = Math.max(4, ...rows.map((r) => r.node.length));
  const phaseW = Math.max(5, ...rows.map((r) => r.phase.length));
  process.stdout.write(
    `${pad("NAME", nameW)}  ${pad("NODE", nodeW)}  ${pad("PHASE", phaseW)}  INFRA\n`,
  );
  for (const r of rows) {
    process.stdout.write(
      `${pad(r.name, nameW)}  ${pad(r.node, nodeW)}  ${pad(r.phase, phaseW)}  ${r.infra}\n`,
    );
  }
  // Part of #519: advisory knob-scope and inert-knob lines, then the shadowed
  // and invalid file lines; advisory only, never refuses, --json stays raw.
  for (const m of manifests) {
    const scope = noderunSchema.nodeRunKnobScopeMismatch(m);
    if (scope !== null) {
      process.stdout.write(`warning: ${scope}\n`);
    }
    for (const w of noderunSchema.nodeRunInertKnobWarnings(m)) {
      process.stdout.write(`warning: ${w}\n`);
    }
  }
  for (const w of fileWarnings) {
    process.stdout.write(`warning: ${w}\n`);
  }
  return 0;
}

async function nodeRunLiveInfra(node: string): Promise<unknown> {
  try {
    const client = getWorkloadNodeClient(node);
    return await withNodeQueryDeadline(node, () => client.infraList.query());
  } catch (err) {
    return { error: (err as Error).message };
  }
}

function writeNodeRunKnobWarnings(
  knobScopeWarning: string | null,
  inertKnobWarnings: readonly string[],
): void {
  if (knobScopeWarning !== null) {
    process.stdout.write(`Warning:    ${knobScopeWarning}\n`);
  }
  for (const w of inertKnobWarnings) {
    process.stdout.write(`Warning:    ${w}\n`);
  }
}

async function runDescribeNodeRun(name: string, json: boolean): Promise<number> {
  const found = noderunStore.findNodeRun(name);
  if (found === null) {
    process.stderr.write(
      `describe: NodeRun ${name} not found in ${noderunStore.defaultNodeRunsDir()} (no valid NodeRun manifest has metadata.name ${name})\n`,
    );
    return 1;
  }
  const manifest: noderunSchema.NodeRun = found;
  const effectivePolicy = effectiveResidencyPolicy(manifest.spec.residency);
  const knobScopeWarning = noderunSchema.nodeRunKnobScopeMismatch(manifest);
  // Part of #519: the same advisory apply prints; never refuses.
  const inertKnobWarnings = noderunSchema.nodeRunInertKnobWarnings(manifest);
  const liveInfra = await nodeRunLiveInfra(manifest.spec.node);
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ manifest, effectivePolicy, liveInfra, ...(knobScopeWarning !== null ? { knobScopeWarning } : {}), ...(inertKnobWarnings.length > 0 ? { inertKnobWarnings } : {}) }, null, 2)}\n`,
    );
    return 0;
  }
  process.stdout.write(`Name:       ${manifest.metadata.name}\n`);
  process.stdout.write(`Node:       ${manifest.spec.node}\n`);
  process.stdout.write(`Budget:     ${formatNodeRunBudget(manifest.spec.budget)}\n`);
  process.stdout.write(`Residency:  ${formatResidencyKnobs(effectivePolicy)}\n`);
  writeNodeRunKnobWarnings(knobScopeWarning, inertKnobWarnings);
  process.stdout.write(`Infra:\n`);
  for (const item of manifest.spec.infra) {
    const flags = [
      item.service ? "service" : "binary",
      ...(item.tarballUrl ? ["ad-hoc-artifact"] : []),
    ].join(",");
    process.stdout.write(`  * ${item.pkg}@${item.version}  (${flags})\n`);
  }
  if (manifest.status) {
    process.stdout.write(
      `Status:     phase=${manifest.status.phase} since=${manifest.status.lastTransitionTime}\n`,
    );
  }
  process.stdout.write(
    `LiveInfra:  ${JSON.stringify(liveInfra, null, 2).replaceAll("\n", "\n            ")}\n`,
  );
  return 0;
}
