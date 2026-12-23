import type { Config } from "@llamactl/core/config/schema";

import { sourceRevision } from "@llamactl/core";
import {
  type CgroupOomSample,
  readCgroupOomSample,
  readOomBaseline,
  writeOomBaseline,
} from "@llamactl/core/cgroupOom";
import { resolveNode } from "@llamactl/core/config/kubeconfig";
import { recordModelHostOomKill } from "@llamactl/core/engines/conditions";
import { resolveEnv } from "@llamactl/core/env";
import {
  modelHostStore,
  noderunReconciler,
  noderunStore,
  workloadLock,
  workloadReconciler,
  workloadStore,
} from "@llamactl/remote";
import {
  externalManagerOf,
  LOCAL_NODE_ID,
  MANAGED_BY_LABEL,
  type ModelHostManifest,
} from "@llamactl/remote/workload/modelhost-schema";
import { join } from "node:path";

import { getGlobals, getNodeClientByName } from "../dispatcher.js";
import {
  defaultHandoverDeps,
  HANDOVER_USAGE,
  parseHandoverFlags,
  runControllerHandover,
} from "./controller-handover.js";
import { makeSpecArtifactResolver } from "./noderun-helpers.js";

const USAGE = `Usage: llamactl controller serve [--interval=<s>] [--once]

Run the reconcile loop against every manifest in the workloads
directory. Each tick queries the target node's serverStatus and
converges:
  * Unchanged when observed already matches desired.
  * Restart when observed mismatches (different rel or extraArgs).
  * Start when no server is running.

Flags:
  --interval=<s>   Seconds between reconcile passes (default 10).
  --once           Run one pass then exit (useful for cron-driven setups).
  --force          Start even when ModelHosts carry a llamactl.io/managed-by
                   label. Labeled hosts stay skipped by the reconciler; each
                   pass logs them as skipped-external with the managing
                   controller.
  --no-reload-on-source-change
                   Keep running even when the controller's own git HEAD
                   moves after startup. Default: exit on a debounced change
                   so launchd reloads fresh code (avoids serving stale logic).

A lock file at $LLAMACTL_WORKLOADS_DIR/.controller.lock guards against
two controllers racing on the same directory. Stale locks from
crashed controllers are stolen automatically when their PID is gone.

A node's kubeconfig rpcTimeouts: { queryMs, mutateMs } block overrides the
default 10 s query / 30 s mutate node RPC deadlines for that node; it is read
once at controller start.

A reconcile error is logged to stderr once per distinct message, again
every 10 minutes while it persists, and once on recovery. For this comparison,
an evict refusal under minResidencySeconds or switchCooldownSeconds counts as
the same message while only its countdown changes. On Linux the controller
reads its own cgroup's memory.events each pass; when oom_kill
rises and a local ModelHost engine is found dead, it logs the OOM kill
and records an OOMKilled condition (see 'llamactl describe workload').

Each pass also reconciles every NodeRun manifest and prints a
'noderun/<name> on <node>: <phase>' line for it on stdout. Each knob warning
on that NodeRun follows as a 'noderun/<name> on <node>: warning: <text>' line:
spec.budget or spec.residency on a NodeRun whose metadata.name differs from
spec.node, or a spec.budget.memoryGiB that makes
spec.residency.safetyMarginRatio inert. A NodeRun file shadowed by another
file with the same metadata.name, or one that fails NodeRun validation, gets a
'noderun file <file>: warning: <text>' line. These warnings are advisory: they
never refuse anything and, unlike reconcile errors, repeat on every pass while
their cause remains.

A workload kept down by the llamactl.io/idle-evicted-at hold logs its action
with the hold time and 'run llamactl residency release-idle <name> to resume'.

Usage: llamactl controller handover --to=<central> --node=<name>
                                  [--timeout=<s>] [--dry-run] [--controller-unit=<name>]

Retire this node's local controller in favour of a central one. The local
controller is stopped only after the central confirms every local ModelHost:
same spec hash, the same engine pid seen through its own route to this node,
and a live controller lock on the directory holding those manifests. Until then
nothing is written and the local controller keeps supervising the seat, so a
hand-over cannot leave it unsupervised. Adoption is recorded by labelling each
host 'llamactl.io/managed-by=<central>', which the reconciler skips. Run
'llamactl controller handover --help' for the flags.
`;

interface ControllerFlags {
  intervalMs: number;
  once: boolean;
  force: boolean;
  reloadOnSourceChange: boolean;
}

export function parseFlags(args: string[]): ControllerFlags | { error: string } {
  let intervalMs = 10_000;
  let once = false;
  let force = false;
  let reloadOnSourceChange = true;
  for (const arg of args) {
    if (arg === "--once") once = true;
    else if (arg === "--force") force = true;
    else if (arg === "--no-reload-on-source-change") reloadOnSourceChange = false;
    else if (arg === "-h" || arg === "--help") return { error: "help" };
    else if (arg.startsWith("--interval=")) {
      const n = Number.parseFloat(arg.slice("--interval=".length));
      if (!Number.isFinite(n) || n <= 0) {
        return { error: `controller: invalid --interval: ${arg}` };
      }
      intervalMs = Math.round(n * 1000);
    } else {
      return { error: `controller: unknown flag ${arg}` };
    }
  }
  return { intervalMs, once, force, reloadOnSourceChange };
}

/**
 * Refusal message when the store holds ModelHosts marked as managed by
 * another controller (llamactl.io/managed-by), or null when none are.
 * --force only lets the controller start; the reconciler still skips those
 * hosts, so a retired local controller can never reclaim a central seat.
 */
export function externallyManagedRefusal(hosts: readonly ModelHostManifest[]): string | null {
  const labeled = hosts.flatMap((host) => {
    const manager = externalManagerOf(host);
    return manager !== null ? [`modelhost/${host.metadata.name} (${manager})`] : [];
  });
  if (labeled.length === 0) return null;
  return (
    `ModelHosts are managed by another controller (llamactl.io/managed-by): ` +
    `${labeled.join(", ")}; refusing to start these seats. ` +
    `Re-run with --force to start anyway (labeled hosts stay skipped).`
  );
}

/**
 * The reconcile-loop boundary check (exported for unit testing without the slow
 * spawn-e2e). Advances the stale streak via the shared core reducer and reports
 * whether the running source changed and whether the change is debounced enough to
 * warrant a reload. `startupRev` null/undefined ⇒ feature off (inert).
 */
export function applyControllerSourceGate(
  state: sourceRevision.StaleStreakState,
  opts: {
    startupRev: string | null | undefined;
    readSourceRevision?: () => string | null;
    reloadStaleChecks?: number;
  },
): {
  nextState: sourceRevision.StaleStreakState;
  shouldReload: boolean;
  currentRev: string | null;
} {
  if (opts.startupRev === null || opts.startupRev === undefined) {
    return { nextState: state, shouldReload: false, currentRev: null };
  }
  const r = sourceRevision.checkSourceStale(opts.startupRev, state, {
    ...(opts.readSourceRevision ? { readSourceRevision: opts.readSourceRevision } : {}),
    ...(opts.reloadStaleChecks !== undefined ? { reloadStaleChecks: opts.reloadStaleChecks } : {}),
  });
  return { nextState: r.state, shouldReload: r.shouldReload, currentRev: r.currentRev };
}

/** How often a reconcile error that keeps repeating is logged again. */
export const RECONCILE_ERROR_REMINDER_MS = 10 * 60_000;

export interface ReconcileErrorEntry {
  message: string;
  firstSeenMs: number;
  lastLoggedMs: number;
  /** Consecutive failing passes with this message. */
  count: number;
}

export type ReconcileErrorLog = ReadonlyMap<string, ReconcileErrorEntry>;

export interface ControllerLogLine {
  stream: "stdout" | "stderr";
  text: string;
}

type ReportForLog = Pick<
  workloadReconciler.ReconcileNodeReport,
  "action" | "error" | "foundDead" | "idleEvictedAt" | "kind" | "managedBy" | "name" | "node"
>;

function reportLabel(r: ReportForLog): string {
  return `${r.kind === "ModelHost" ? "modelhost" : "modelrun"}/${r.name} on ${r.node}`;
}

/** The action, plus the managing controller on a `skipped-external` row, plus
 *  the durable idle hold and its release verb on a row the hold kept down. */
function reportOutcome(r: ReportForLog): string {
  if (r.idleEvictedAt !== undefined) {
    return (
      `${r.action} (idle-evicted at ${r.idleEvictedAt} via ` +
      `${workloadReconciler.IDLE_EVICTED_AT_ANNOTATION}; run llamactl residency ` +
      `release-idle ${r.name} to resume)`
    );
  }
  if (r.action !== "skipped-external" || !r.managedBy) return r.action;
  return `${r.action} (managed by ${r.managedBy} via ${MANAGED_BY_LABEL})`;
}

function stamp(nowMs: number): string {
  return `[${new Date(nowMs).toISOString()}]`;
}

/**
 * Fold the changing countdown seconds in the two residency-policy evict
 * refusal phrases (#519) so they compare as one recurring reconcile error.
 * The threshold and eviction victim stay in the key, so a changed policy or
 * victim is still a new message.
 */
export function reconcileErrorKey(message: string): string {
  return message
    .replaceAll(
      /(it has been ready for )\d+(s, under the node's minResidencySeconds of \d+; retry in )\d+(s)/g,
      "$1<n>$2<n>$3",
    )
    .replaceAll(
      /(the node's last profile switch was )\d+(s ago, under the node's switchCooldownSeconds of \d+; retry in )\d+(s)/g,
      "$1<n>$2<n>$3",
    );
}

/**
 * Turn one pass's reports into log lines. A reconcile error goes to stderr
 * as a WARN the first time it is seen and whenever its message changes, except
 * that a residency-policy refusal whose only change is its countdown is not a
 * new message. It is repeated as a reminder at most every `reminderMs` while
 * it persists, and is closed by one recovery line; in between it is counted,
 * not printed. Healthy reports keep their per-pass stdout line; a
 * `skipped-external` row names the managing controller and the label, and an
 * idle-held row names the hold, the annotation stamped on it and the
 * `release-idle` verb that clears it. A workload missing from the pass
 * (deleted) drops out of the state silently.
 */
export function reduceReconcileReportLog(
  state: ReconcileErrorLog,
  reports: readonly ReportForLog[],
  nowMs: number,
  reminderMs: number = RECONCILE_ERROR_REMINDER_MS,
): { nextState: Map<string, ReconcileErrorEntry>; lines: ControllerLogLine[] } {
  const ts = stamp(nowMs);
  const nextState = new Map<string, ReconcileErrorEntry>();
  const lines: ControllerLogLine[] = [];
  for (const r of reports) {
    const label = reportLabel(r);
    const prev = state.get(label);
    if (r.error === undefined) {
      if (prev) {
        const text = `${ts} ${label}: recovered after ${String(prev.count)} failed pass(es)`;
        lines.push({ stream: "stderr", text });
      }
      lines.push({ stream: "stdout", text: `${ts} ${label}: ${reportOutcome(r)}` });
      continue;
    }
    if (prev === undefined || reconcileErrorKey(prev.message) !== reconcileErrorKey(r.error)) {
      nextState.set(label, { message: r.error, firstSeenMs: nowMs, lastLoggedMs: nowMs, count: 1 });
      lines.push({ stream: "stderr", text: `${ts} WARN ${label}: ${r.action} error=${r.error}` });
      continue;
    }
    const entry = { ...prev, message: r.error, count: prev.count + 1 };
    if (nowMs - prev.lastLoggedMs >= reminderMs) {
      entry.lastLoggedMs = nowMs;
      const since = new Date(prev.firstSeenMs).toISOString();
      lines.push({
        stream: "stderr",
        text: `${ts} WARN ${label}: still failing (${String(entry.count)} passes since ${since}) error=${r.error}`,
      });
    }
    nextState.set(label, entry);
  }
  return { nextState, lines };
}

/**
 * The startup gate: null when the controller may proceed, otherwise the
 * refusal message. --force only lets the controller start; the reconciler
 * still skips the labeled hosts each pass.
 */
function externalSeatRefusal(parsed: ControllerFlags, workloadsDir: string): string | null {
  if (parsed.force) return null;
  return externallyManagedRefusal(modelHostStore.listModelHosts(workloadsDir));
}

export interface OomWatchState {
  /** Last cgroup sample seen, seeded from the persisted baseline. */
  last: CgroupOomSample | null;
  /** Kills counted but not yet matched to a dead engine (held one pass). */
  pendingKills: number;
}

/** OOM kills that cannot be matched to one engine: fewer kills than engines found dead. */
export interface AmbiguousOomKills {
  kills: number;
  hosts: string[];
}

/** One pass of the OOM watch: the state to carry forward and what to report. */
export interface OomWatchStep {
  nextState: OomWatchState;
  oomKilled: string[];
  unattributedKills: number;
  /** #196: set when fewer kills than dead engines leave every kill unmatched; null otherwise. */
  ambiguousKills: AmbiguousOomKills | null;
}

/**
 * Attribute a rise of the controller cgroup's oom_kill counter to the local
 * ModelHost engines found dead in the same pass. The kernel counts a kill
 * before the task is gone, so a sample taken after the pass covers every
 * engine the pass found dead; a kill that lands after a host's status check
 * is counted first, so an unmatched rise is held for one more pass and then
 * reported as unattributed. A new cgroup path or a lower counter (the cgroup
 * was recreated) re-baselines without attributing anything. When fewer kills
 * are counted than engines were found dead, no kill can be matched to one
 * engine: they are reported once as ambiguous and recorded on none (#196).
 */
export function advanceOomWatch(
  state: OomWatchState,
  sample: CgroupOomSample | null,
  deadHosts: readonly string[],
): OomWatchStep {
  const quiet = { oomKilled: [], unattributedKills: 0, ambiguousKills: null };
  if (sample === null) return { nextState: state, ...quiet };
  const { last } = state;
  const reset = { last: sample, pendingKills: 0 };
  if (last?.cgroup !== sample.cgroup || sample.oomKill < last.oomKill) {
    return { nextState: reset, ...quiet };
  }
  const rise = sample.oomKill - last.oomKill;
  const pending = state.pendingKills + rise;
  if (pending === 0) return { nextState: reset, ...quiet };
  if (deadHosts.length > pending) {
    // #196: fewer kills than engines found dead, so no kill can be matched to
    // one engine. Report them once, record none, and count them as accounted
    // for so the persisted baseline advances.
    return {
      nextState: reset,
      oomKilled: [],
      unattributedKills: 0,
      ambiguousKills: { kills: pending, hosts: [...deadHosts] },
    };
  }
  if (deadHosts.length > 0) {
    return {
      nextState: reset,
      oomKilled: [...deadHosts],
      unattributedKills: 0,
      ambiguousKills: null,
    };
  }
  if (rise === 0) {
    return { nextState: reset, oomKilled: [], unattributedKills: pending, ambiguousKills: null };
  }
  // #196: kills held from the previous pass have waited their one pass, so
  // report them now and hold only this pass's rise. Re-holding them with the
  // new rise would never report them while the counter keeps climbing.
  return {
    nextState: { last: sample, pendingKills: rise },
    oomKilled: [],
    unattributedKills: state.pendingKills,
    ambiguousKills: null,
  };
}

/**
 * The sample to persist as the baseline: the counter through the last kill the
 * controller has accounted for. A kill held in `pendingKills` stays above the
 * baseline, so a controller restarted by OOMPolicy=stop sees the rise again on
 * its first pass instead of logging a plain unexpected exit.
 */
export function oomBaselineFor(state: OomWatchState): CgroupOomSample | null {
  if (state.last === null) return null;
  return { cgroup: state.last.cgroup, oomKill: state.last.oomKill - state.pendingKills };
}

/** Local ModelHosts this pass found dead that were not already failing. A
 *  remote host's foundDead (#308) reflects controller history, not an engine
 *  in this cgroup, so it never counts toward OOM attribution. */
export function newlyDeadHosts(
  reports: readonly ReportForLog[],
  errorLog: ReconcileErrorLog,
): string[] {
  return reports
    .filter(
      (r) => r.node === LOCAL_NODE_ID && r.foundDead === true && !errorLog.has(reportLabel(r)),
    )
    .map((r) => r.name);
}

/** #196: one line for kills counted while several engines were found dead. */
function ambiguousKillsLine(
  ts: string,
  counter: string,
  sample: CgroupOomSample | null,
  ambiguous: AmbiguousOomKills,
): ControllerLogLine {
  const engines = `${String(ambiguous.hosts.length)} engines found dead (${ambiguous.hosts.join(", ")})`;
  return {
    stream: "stderr",
    text: `${ts} WARN controller cgroup ${sample?.cgroup ?? "?"}: ${String(ambiguous.kills)} OOM kill(s) (oom_kill ${counter}) among ${engines}; not attributed to one engine`,
  };
}

export function deadHostLines(
  reports: readonly ReportForLog[],
  deadHosts: readonly string[],
  watch: {
    oomKilled: readonly string[];
    unattributedKills: number;
    ambiguousKills: AmbiguousOomKills | null;
  },
  sample: CgroupOomSample | null,
  nowMs: number,
): ControllerLogLine[] {
  const ts = stamp(nowMs);
  const counter = String(sample?.oomKill ?? 0);
  const lines: ControllerLogLine[] = [];
  for (const name of deadHosts) {
    if (watch.oomKilled.includes(name)) {
      const text = `${ts} WARN modelhost/${name}: engine was OOM-killed (cgroup oom_kill ${counter}); restarting`;
      lines.push({ stream: "stderr", text });
      continue;
    }
    // A death whose restart failed is reported by the reconcile-error line.
    const report = reports.find((r) => r.kind === "ModelHost" && r.name === name);
    if (report === undefined || report.error !== undefined) continue;
    const text = `${ts} WARN ${reportLabel(report)}: engine had exited unexpectedly; restarted`;
    lines.push({ stream: "stderr", text });
  }
  if (watch.unattributedKills > 0) {
    lines.push({
      stream: "stderr",
      text: `${ts} WARN controller cgroup ${sample?.cgroup ?? "?"}: ${String(watch.unattributedKills)} OOM kill(s) (oom_kill ${counter}) not matched to a ModelHost engine`,
    });
  }
  if (watch.ambiguousKills !== null) {
    lines.push(ambiguousKillsLine(ts, counter, sample, watch.ambiguousKills));
  }
  return lines;
}

function writeLines(lines: readonly ControllerLogLine[]): void {
  for (const line of lines) {
    (line.stream === "stderr" ? process.stderr : process.stdout).write(`${line.text}\n`);
  }
}

export interface ControllerPassState {
  errors: ReconcileErrorLog;
  oom: OomWatchState;
}

function oomBaselineFile(workloadsDir: string): string {
  return join(workloadsDir, ".controller-oom.json");
}

function setupSignalHandlers(
  stopping: { value: boolean },
  wakeRef: { wake: (() => void) | null },
): {
  isStopping: () => boolean;
  onSignal: (sig: NodeJS.Signals) => void;
} {
  const onSignal = (sig: NodeJS.Signals): void => {
    if (stopping.value) return;
    stopping.value = true;
    process.stdout.write(`controller: received ${sig}, exiting after current reconcile\n`);
    wakeRef.wake?.();
  };
  const isStopping = (): boolean => stopping.value;
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return { isStopping, onSignal };
}

/**
 * Subcommand + flag preflight. Returns the serve flags, or a process exit
 * code once USAGE / the error has been written. Extracted from runController
 * to keep that function within the complexity budget.
 */
function parseServeInvocation(args: string[]): ControllerFlags | { code: number } {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "-h" || sub === "--help" || sub === "help") {
    process.stdout.write(USAGE);
    return { code: sub === undefined ? 1 : 0 };
  }
  if (sub !== "serve") {
    process.stderr.write(`Unknown controller subcommand: ${sub}\n\n${USAGE}`);
    return { code: 1 };
  }
  const parsed = parseFlags(rest);
  if ("error" in parsed) {
    const stream = parsed.error === "help" ? process.stdout : process.stderr;
    stream.write(USAGE);
    return { code: parsed.error === "help" ? 0 : 1 };
  }
  return parsed;
}

/**
 * `controller handover` dispatch, ahead of the serve preflight: null when the
 * args are a serve invocation, otherwise the handover's process exit code.
 */
async function handoverInvocation(args: readonly string[]): Promise<number | null> {
  const [sub, ...rest] = args;
  if (sub !== "handover") return null;
  const parsed = parseHandoverFlags(rest);
  if ("error" in parsed) {
    const help = parsed.error === "help";
    (help ? process.stdout : process.stderr).write(
      help ? HANDOVER_USAGE : `${parsed.error}\n\n${HANDOVER_USAGE}`,
    );
    return help ? 0 : 1;
  }
  const workloadsDir = workloadStore.defaultWorkloadsDir();
  return await runControllerHandover(parsed, defaultHandoverDeps(workloadsDir, parsed));
}

type NodeRpcTimeoutsForNode = (
  nodeName: string,
) => { queryMs?: number; mutateMs?: number } | undefined;

/**
 * #221: resolves a per-node controller→node RPC deadline from the kubeconfig's
 * `rpcTimeouts` block. Returns undefined when the node has no block or cannot
 * be resolved, so the reconcile pass falls back to its defaults. Fields are
 * mapped conditionally so the result matches the remote Partial<NodeRpcTimeouts>
 * contract under exactOptionalPropertyTypes (zod optionals carry `| undefined`).
 * `contextName` carries the `--context` global so a same-named node resolves
 * through the selected context, matching the dispatcher's own node lookup.
 */
export function nodeRpcTimeoutsFromConfig(
  cfg: Config,
  contextName?: string | null,
): NodeRpcTimeoutsForNode {
  return (nodeName: string): { queryMs?: number; mutateMs?: number } | undefined => {
    let block: { queryMs?: number | undefined; mutateMs?: number | undefined } | undefined;
    try {
      block = resolveNode(cfg, nodeName, contextName ?? undefined).node.rpcTimeouts;
    } catch {
      return undefined;
    }
    if (block === undefined) return undefined;
    return {
      ...(block.queryMs !== undefined ? { queryMs: block.queryMs } : {}),
      ...(block.mutateMs !== undefined ? { mutateMs: block.mutateMs } : {}),
    };
  };
}

export async function runController(args: string[]): Promise<number> {
  const handover = await handoverInvocation(args);
  if (handover !== null) return handover;
  const invocation = parseServeInvocation(args);
  if ("code" in invocation) return invocation.code;
  const parsed = invocation;

  const { config: kubecfg } = await import("@llamactl/remote");
  // Honour `--cluster-config` (which lands in getGlobals().configPath) so the
  // controller reconciles against the same kubeconfig every other verb uses,
  // matching loadConfigForDispatch; fall back to the LLAMACTL_CONFIG/default.
  const cfgPath = getGlobals().configPath ?? kubecfg.defaultConfigPath();
  // Reuse the canonical resolver instead of reinventing the
  // DEV_STORAGE→~/.llamactl base (the inline copy used $HOME +
  // `??`, which fed an "undefined/.llamactl" path when HOME was
  // unset and kept an empty-string DEV_STORAGE).
  const workloadsDir = workloadStore.defaultWorkloadsDir();
  const refusal = externalSeatRefusal(parsed, workloadsDir);
  if (refusal !== null) {
    process.stderr.write(`controller: ${refusal}\n`);
    return 1;
  }
  const cfg = kubecfg.loadConfig(cfgPath);
  // The started banner echoes the cluster/context actually loaded from cfgPath,
  // so an operator can confirm --cluster-config was honoured rather than the
  // config silently falling back to the default file's context.
  const activeContext = getGlobals().contextName ?? cfg.currentContext;
  const resolveNodeIdentity = (n: string): string | null => {
    try {
      return kubecfg.resolveNode(cfg, n).node.endpoint || null;
    } catch {
      return null;
    }
  };
  const rpcTimeoutsFor = nodeRpcTimeoutsFromConfig(cfg, getGlobals().contextName);

  const acquired = workloadLock.acquireLock(workloadsDir);
  if ("error" in acquired) {
    process.stderr.write(`controller: ${acquired.error}\n`);
    return 1;
  }
  process.stdout.write(
    `controller started pid=${String(process.pid)} workloads=${workloadsDir} cfg=${cfgPath} context=${activeContext}\n`,
  );

  // Source-staleness auto-reload: capture the running source revision once; the
  // serve loop exits (→ launchd reload) once a confirmed post-startup change is
  // debounced. null (not a git checkout) ⇒ detection disabled.
  const startupRev = sourceRevision.getSourceRevision();
  process.stdout.write(
    startupRev
      ? `controller: source-staleness reload ARMED at ${startupRev}\n`
      : `controller: source-staleness reload OFF — no git checkout resolved (compiled binary or non-git deploy); run 'llamactl infra restart-control-plane' after deploys\n`,
  );

  const stopping = { value: false };
  const wakeRef: { wake: (() => void) | null } = { wake: null };
  const { isStopping, onSignal } = setupSignalHandlers(stopping, wakeRef);

  const runOnePass = (state: ControllerPassState): Promise<ControllerPassState> =>
    runReconcilePass(workloadsDir, resolveNodeIdentity, rpcTimeoutsFor, state);
  const initialPass: ControllerPassState = {
    errors: new Map(),
    oom: { last: readOomBaseline(oomBaselineFile(workloadsDir)), pendingKills: 0 },
  };

  try {
    if (parsed.once) {
      await runOnePass(initialPass);
      return 0;
    }
    await runServeLoop(parsed, stopping, wakeRef, isStopping, runOnePass, initialPass, startupRev);
    return 0;
  } finally {
    workloadLock.releaseLock(acquired);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

/** Seam over observeOomKills' four side effects; defaults are the production calls. */
export interface OomObserveDeps {
  readSample?: () => CgroupOomSample | null;
  writeBaseline?: (file: string, sample: CgroupOomSample) => void;
  recordKill?: (name: string, oomKill: number) => void;
  writeLines?: (lines: readonly ControllerLogLine[]) => void;
}

/**
 * Sample the controller cgroup after a pass, attribute any new OOM kill to
 * the local engines the pass found dead, record it on their conditions, and
 * keep the persisted baseline current so a kill during a controller restart
 * still counts.
 */
export function observeOomKills(
  workloadsDir: string,
  state: ControllerPassState,
  reports: readonly ReportForLog[],
  nowMs: number,
  deps: OomObserveDeps = {},
): OomWatchState {
  const readSample = deps.readSample ?? readCgroupOomSample;
  const writeBaseline = deps.writeBaseline ?? writeOomBaseline;
  const recordKill =
    deps.recordKill ??
    ((name: string, oomKill: number): void => {
      recordModelHostOomKill({ name }, oomKill, resolveEnv(process.env));
    });
  const emit = deps.writeLines ?? writeLines;
  const sample = readSample();
  const deadHosts = newlyDeadHosts(reports, state.errors);
  const watch = advanceOomWatch(state.oom, sample, deadHosts);
  const before = oomBaselineFor(state.oom);
  const after = oomBaselineFor(watch.nextState);
  if (after !== null && (after.cgroup !== before?.cgroup || after.oomKill !== before.oomKill)) {
    writeBaseline(oomBaselineFile(workloadsDir), after);
  }
  if (sample) {
    for (const name of watch.oomKilled) {
      try {
        recordKill(name, sample.oomKill);
      } catch {
        // The log line below still reports the kill.
      }
    }
  }
  emit(deadHostLines(reports, deadHosts, watch, sample, nowMs));
  return watch.nextState;
}

/** Seam over the two reconciler entry points so tests can assert the pass
 *  wiring (notably that `rpcTimeoutsFor` reaches both) without live nodes. */
export interface ReconcilePassDeps {
  reconcileModelRuns?: (
    opts: workloadReconciler.ReconcileOptions,
  ) => Promise<workloadReconciler.ReconcileResult>;
  reconcileNodeRuns?: (
    opts: noderunReconciler.NodeRunReconcileOptions,
  ) => Promise<noderunReconciler.NodeRunReconcileResult>;
}

/** Part of #519: the console lines for one NodeRun report — the phase line, then one
 *  `warning:` line per knob warning. Lines carry no trailing newline. There is no
 *  dedupe: like the phase line, a warning repeats on every pass while the manifest
 *  stays unchanged. */
export function nodeRunReportLines(
  r: noderunReconciler.NodeRunReconcileReport,
  iso: string,
): string[] {
  const tail = r.error ? ` error=${r.error}` : "";
  const actions = r.actions > 0 ? ` actions=${String(r.actions)}` : "";
  const label = `[${iso}] noderun/${r.name} on ${r.node}`;
  return [
    `${label}: ${r.phase}${actions}${tail}`,
    ...(r.warnings ?? []).map((w) => `${label}: warning: ${w}`),
  ];
}

/** Part of #519: one `[iso] noderun file <file>: warning: <text>` line per shadowed
 *  NodeRun file, and none when the pass reported no duplicates. There is no dedupe:
 *  like the knob warning lines, these repeat on every pass while the duplicate file
 *  stays on disk. */
export function shadowedNodeRunLines(
  shadowed: readonly noderunStore.ShadowedNodeRunFile[] | undefined,
  iso: string,
): string[] {
  return (shadowed ?? []).map(
    (s) => `[${iso}] noderun file ${s.file}: warning: ${noderunStore.shadowedNodeRunWarning(s)}`,
  );
}

/** Part of #519: one `[iso] noderun file <file>: warning: <text>` line per invalid
 *  NodeRun file, and none when the pass reported none. There is no dedupe: the
 *  lines repeat on every pass while the file stays invalid. */
export function invalidNodeRunLines(
  invalid: readonly noderunStore.InvalidNodeRunFile[] | undefined,
  iso: string,
): string[] {
  return (invalid ?? []).map(
    (e) => `[${iso}] noderun file ${e.file}: warning: ${noderunStore.invalidNodeRunWarning(e)}`,
  );
}

export async function runReconcilePass(
  workloadsDir: string,
  resolveNodeIdentity: (n: string) => string | null,
  rpcTimeoutsFor: NodeRpcTimeoutsForNode,
  state: ControllerPassState,
  deps: ReconcilePassDeps = {},
): Promise<ControllerPassState> {
  // ModelRun pass — converges llama-server lifecycle per manifest.
  const modelrunResult = await (deps.reconcileModelRuns ?? workloadReconciler.reconcileOnce)({
    workloadsDir,
    getClient: (nodeName) => getNodeClientByName(nodeName),
    resolveNodeIdentity,
    rpcTimeoutsFor,
    onEvent: (e) => {
      process.stdout.write(`[${new Date().toISOString()}] ${e.name}: ${e.message}\n`);
    },
  });
  // NodeRun pass — converges infra inventory per manifest.
  const noderunResult = await (deps.reconcileNodeRuns ?? noderunReconciler.reconcileNodeRunsOnce)({
    workloadsDir,
    getClient: (nodeName) => getNodeClientByName(nodeName),
    resolveNodeIdentity,
    rpcTimeoutsFor,
    getArtifactResolver: (_node, client) =>
      makeSpecArtifactResolver({
        client: client as unknown as Parameters<typeof makeSpecArtifactResolver>[0]["client"],
      }),
    onReport: (r) => {
      const iso = new Date().toISOString();
      for (const line of nodeRunReportLines(r, iso)) {
        process.stdout.write(`${line}\n`);
      }
    },
  });
  // Part of #519: shadowed-file warnings go out right after the NodeRun reports and
  // before the idle line, so a directory full of duplicates never looks clean.
  const shadowedIso = new Date().toISOString();
  for (const line of shadowedNodeRunLines(noderunResult.shadowed, shadowedIso)) {
    process.stdout.write(`${line}\n`);
  }
  for (const line of invalidNodeRunLines(noderunResult.invalid, shadowedIso)) {
    process.stdout.write(`${line}\n`);
  }
  const nowMs = Date.now();
  const oom = observeOomKills(workloadsDir, state, modelrunResult.reports, nowMs);
  if (modelrunResult.reports.length === 0 && noderunResult.reports.length === 0) {
    process.stdout.write(`${stamp(nowMs)} idle (no manifests in ${workloadsDir})\n`);
    return { errors: new Map(), oom };
  }
  const log = reduceReconcileReportLog(state.errors, modelrunResult.reports, nowMs);
  writeLines(log.lines);
  return { errors: log.nextState, oom };
}

/**
 * One loop-boundary source check: advance the stale streak, and if the running
 * source changed since startup, warn — exiting (→ launchd reload) once the change
 * is debounced and reload is enabled. Returns the next streak state plus the next
 * log signature. To avoid per-boundary stderr spam (e.g. under
 * --no-reload-on-source-change, where currentRev stays != startupRev forever), the
 * warning is emitted only when the `(currentRev, reloading)` signature CHANGES from
 * the last emitted one — log on transition, not on every poll. The first stale
 * boundary and the reload-flip boundary both have a new signature, so both emit.
 * Extracted from runServeLoop to keep that loop body under the complexity budget.
 */
function controllerSourceBoundary(
  staleState: sourceRevision.StaleStreakState,
  startupRev: string | null,
  reloadOnSourceChange: boolean,
  lastSig: string | null,
): { nextState: sourceRevision.StaleStreakState; nextSig: string | null } {
  const gate = applyControllerSourceGate(staleState, { startupRev });
  if (gate.currentRev !== null && gate.currentRev !== startupRev) {
    const reloading = gate.shouldReload && reloadOnSourceChange;
    const sig = `${gate.currentRev}|${String(reloading)}`;
    if (sig !== lastSig) {
      process.stderr.write(
        `controller: source revision changed since startup (was ${String(startupRev)}, now ${gate.currentRev})${reloading ? " — reloading" : ""}\n`,
      );
      if (reloading) process.exit(0);
      return { nextState: gate.nextState, nextSig: sig };
    }
  }
  return { nextState: gate.nextState, nextSig: lastSig };
}

// Race the sleep against a SIGTERM-triggered `wake()` so the
// loop exits promptly even during a long --interval.
async function sleepInterruptible(
  sleepMs: number,
  wakeRef: { wake: (() => void) | null },
): Promise<void> {
  await new Promise<void>((r) => {
    const timer = setTimeout(() => {
      wakeRef.wake = null;
      r();
    }, sleepMs);
    wakeRef.wake = (): void => {
      clearTimeout(timer);
      wakeRef.wake = null;
      r();
    };
  });
}

// Loop forever. Interval is measured between pass START times so
// slow passes don't bunch up on a naive "sleep N after finish".
async function runServeLoop(
  parsed: ControllerFlags,
  stopping: { value: boolean },
  wakeRef: { wake: (() => void) | null },
  isStopping: () => boolean,
  runOnePass: (state: ControllerPassState) => Promise<ControllerPassState>,
  initialPass: ControllerPassState,
  startupRev: string | null,
): Promise<void> {
  let staleState: sourceRevision.StaleStreakState = { streak: 0 };
  let lastSourceStaleSig: string | null = null;
  // Reconcile-error dedup and OOM-watch state, threaded pass to pass like the
  // source-staleness signature below.
  let passState = initialPass;
  while (!stopping.value) {
    const start = Date.now();
    try {
      passState = await runOnePass(passState);
    } catch (err) {
      process.stderr.write(
        `[${new Date().toISOString()}] reconcile error: ${(err as Error).message}\n`,
      );
    }
    if (isStopping()) break;
    // Loop boundary (after a completed pass): if the running source changed, warn
    // on each (rev,reloading) transition and — once debounced — exit so launchd
    // reloads fresh code.
    const boundary = controllerSourceBoundary(
      staleState,
      startupRev,
      parsed.reloadOnSourceChange,
      lastSourceStaleSig,
    );
    staleState = boundary.nextState;
    lastSourceStaleSig = boundary.nextSig;
    const elapsed = Date.now() - start;
    const sleepMs = Math.max(100, parsed.intervalMs - elapsed);
    await sleepInterruptible(sleepMs, wakeRef);
  }
}
